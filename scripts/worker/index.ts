import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { createApp } from '../../apps/api/app.ts';
import { createBundle } from '../../packages/bundles/index.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { createGroup } from '../../packages/group/index.ts';
import { issueSession, type SignedIn, session } from '../../packages/identity/index.ts';
import { processNext } from '../../packages/jobs/timeline.ts';
import { post } from '../../packages/ledger/index.ts';
import { configure } from '../../packages/pricing/index.ts';
import { receive } from '../../packages/store/tenders.ts';
import { products } from './products.ts';

type Env = { DEMO_DATABASE_URL: string; DEMO_REVISION?: string };
const login = z.strictObject({
  seed: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(['member', 'admin', 'agent']),
});
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export function actorFor(seed: string, day: string) {
  const hex = digest(`market5|${day}|${seed}`);
  return hex.slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
}
export function database(raw: string) {
  const url = new URL(raw);
  const local = url.hostname === '127.0.0.1';
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'accthub_runtime' ||
    !url.password ||
    url.pathname !== '/accthub_demo' ||
    (!local && !url.hostname.endsWith('.neon.tech')) ||
    url.search ||
    url.hash
  )
    throw new Error('需要独立的演示库运行账号');
  return postgres(raw, {
    ssl: !local,
    max: 1,
    connect_timeout: 8,
    prepare: false,
    onnotice: () => undefined,
  });
}

const provider = z.enum(['Stripe', 'Alipay', 'Epay', 'USDT']);
const voucher = (tenant: string) => digest(`voucher:${tenant}`).slice(0, 36).toUpperCase();

async function cashier(root: PostgresJsDatabase, actor: SignedIn, request: Request) {
  const { tenant, buyer } = actor;
  const input =
    request.method === 'POST'
      ? z.strictObject({ provider }).safeParse(await request.json().catch(() => null))
      : null;
  if (input && !input.success) return reply({ code: 'INVALID' }, 400);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      const prefix = `demo:${buyer}:`;
      // 各渠道各一笔固定测试入账。锁后读取已有凭证，重试不会重复增加余额。
      if (input) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${prefix},0))`);
      const paid = (
        await tx.execute<{ event: string }>(
          sql`select event from ledger_entries where tenant=${tenant} and event like ${`${prefix}%`}`
        )
      ).map((x) => x.event.slice(prefix.length));
      if (input && !paid.includes(input.data.provider)) {
        await post(tx, tenant, prefix + input.data.provider, 'cash', `wallet:${buyer}`, 2000n);
        paid.push(input.data.provider);
      }
      const [unused] = await tx.execute(
        sql`select 1 from vouchers where tenant=${tenant} and digest=${digest(voucher(tenant))} and redeemed_by is null`
      );
      return reply({ paid, code: unused ? voucher(tenant) : null });
    })
  );
}

async function openShop(root: PostgresJsDatabase, input: z.infer<typeof login>) {
  const day = new Date().toISOString().slice(0, 10);
  const tenant = actorFor(input.seed, day);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      // 同一随机种子按日独立建店。禁止使用正式库、管理账号或关闭行级隔离的环境。
      const [gate] = await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenant},0))
   where current_database()='accthub_demo' and current_user='accthub_runtime' and row_security_active('purchases')
   and (now() at time zone 'UTC')::date=${day}::date`);
      if (!gate) throw new Error('演示环境未就绪');
      const [store] = await tx.execute(sql`select 1 from tenants where tenant=${tenant}`);
      if (!store) {
        const quota = await tx.execute(sql`insert into auth_limits(scope,attempts,expires_at)
     select ${`demo:${day}`},1,now()+interval '2 days' where pg_database_size(current_database())<400000000
     on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<300 returning attempts`);
        if (!quota.length) return reply({ code: 'RATE_LIMITED' }, 429);
        await tx.execute(sql`insert into tenants(tenant,slug) values (${tenant},${`demo-${tenant}`})`);
        const accounts = await tx.execute<{
          buyer: string;
          role: string;
        }>(sql`insert into accounts(tenant,email,password_hash,role)
      select ${tenant},name||'@example.invalid','-',name from unnest(array['member','admin','agent']) name returning buyer,role`);
        const owner = accounts.find((a) => a.role === 'admin');
        if (!owner) throw new Error('缺少演示商家');
        const admin = { tenant, buyer: owner.buyer, role: 'admin' as const };
        const studio = products.find((p) => p.title === 'Studio')?.sku;
        const notes = products.find((p) => p.title === 'Notes')?.sku;
        if (!studio || !notes) throw new Error('演示商品不完整');
        await tx.execute(sql`insert into coupons(tenant,issued_by,code,cents,expires_at,quota,remaining)
          values (${tenant},${admin.buyer},'BETA2',100,now()+interval '1 day',10,10)`);
        const flash = crypto.randomUUID();
        const rows = products.map(
          (p) =>
            sql`(${tenant},${p.sku},${p.title},${p.price},200,${p.available},${p.category},${p.description},${p.featured},${p.priority},${JSON.stringify(p.tags)}::jsonb,${JSON.stringify(p.translations)}::jsonb)`
        );
        await tx.execute(
          sql`insert into offers(tenant,sku,title,price,cost,available,category,description,featured,priority,tags,translations) values ${sql.join(rows, sql`,`)}`
        );
        await tx.execute(
          sql`insert into offers(tenant,sku,title,price,cost,available) values (${tenant},${flash},'Canvas',990,200,3)`
        );
        await post(
          tx,
          tenant,
          'opening',
          'inventory',
          'equity',
          BigInt(products.reduce((sum, p) => sum + p.available, 3)) * 200n
        );
        await tx.execute(
          sql`insert into vouchers(tenant,digest,cents,issued_by) values(${tenant},${digest(voucher(tenant))},1000,${owner.buyer})`
        );
        const end = new Date(Date.now() + 86400000).toISOString();
        await createGroup(tx, admin, { sku: notes, price: '590', goal: 2, deadline: end });
        const family = products.find((p) => p.title.startsWith('Netflix 4K 家庭组'));
        if (!family) throw new Error('缺少拼团演示商品');
        await createGroup(tx, admin, { sku: family.sku, price: '1990', goal: 2, deadline: end });
        await createBundle(tx, admin, { title: 'Studio + Notes', price: '1590', skus: [studio, notes] });
        await configure(tx, admin, {
          sku: flash,
          version: 1,
          mode: 'flash',
          starts: new Date(Date.now() - 60000).toISOString(),
          ends: end,
          quota: 3,
          price: '490',
        });
        for (const { buyer } of accounts)
          await post(tx, tenant, `receipt:${buyer}`, 'cash', `wallet:${buyer}`, 5000n);
      }
      const [actor] = await tx.execute<{ buyer: string }>(
        sql`select buyer from accounts where tenant=${tenant} and role=${input.role} and not suspended`
      );
      if (!actor) return reply({ code: 'UNAUTHORIZED' }, 401);
      await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${actor.buyer}`);
      const token = await issueSession(tx, tenant, actor.buyer);
      await tx.execute(
        sql`update sessions set expires_at=least(expires_at,((${day}::date+1)::timestamp at time zone 'UTC')) where digest=${digest(token)}`
      );
      return reply({ token });
    })
  );
}
// 每家演示店每天至多发起 60 次下单尝试。已创建订单的领取与退款不受此限。
async function reserveDemoAttempt(root: PostgresJsDatabase, tenant: string) {
  return withTenant(tenant, () =>
    tenantDatabase(root).execute(sql`insert into auth_limits(scope,attempts,expires_at)
 values(${`orders:${tenant}`},1,now()+interval '1 day')
 on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<60 returning attempts`)
  );
}

async function settle(root: PostgresJsDatabase, { tenant, buyer }: SignedIn, id: string) {
  if (!z.uuid().safeParse(id).success) return reply({ code: 'INVALID' }, 400);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      const [payment] = await tx.execute<{
        state: string;
        cents: string;
        checkout_id: string;
      }>(sql`select state,cents::text,checkout_id from checkout_payments
 where tenant=${tenant} and buyer=${buyer} and request_id=${id} and provider='alipay' for update`);
      if (!payment) return reply({ code: 'NOT_FOUND' }, 404);
      if (payment.state === 'applied') return reply({ ok: true });
      const [held] = await tx.execute(
        sql`select 1 from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=${payment.checkout_id} and state='pending' and expires_at>clock_timestamp() and price-promo_cents=${payment.cents} for update`
      );
      if (!held || payment.state !== 'pending') return reply({ code: 'CONFLICT' }, 409);
      // 仅演示库创建一笔完整的模拟渠道收据，金额以本人预留单为准。
      const [row] = await tx.execute<{
        id: string;
        tenant: string;
        buyer: string;
        request_id: string;
        cents: string;
      }>(sql`insert into alipay_topups(tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,trade_no,paid_at)
 values(${tenant},${buyer},${id},${tenant},'sandbox',${tenant},${payment.cents},'paid',${id},clock_timestamp()) returning id,tenant,buyer,request_id,cents::text`);
      await receive(tx, 'alipay', row);
      return reply({ ok: true });
    })
  );
}
const writes = new Set([
  '/api/auth/logout',
  '/api/redeem',
  '/api/demo/cashier',
  '/api/quote',
  '/api/referrals/quote',
  '/api/checkout/preflight',
  '/api/assets/favorites',
  '/api/seats/language',
]);
const trade =
  /^\/api\/(?:orders(?:\/[a-f0-9-]{36}\/(?:claim|refund))?|groups\/[a-f0-9-]{36}\/join|bundles\/[a-f0-9-]{36}\/buy|pricing\/checkout)$/;
export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/readyz')
      return reply({ revision: env.DEMO_REVISION, mode: 'demo', configured: !!env.DEMO_DATABASE_URL });
    const signin = pathname === '/api/demo/login' && request.method === 'POST';
    if (!pathname.startsWith('/api/') || !/^[/a-zA-Z0-9_-]+$/.test(pathname))
      return reply({ code: 'NOT_FOUND' }, 404);
    const order =
      request.method === 'POST' &&
      (trade.test(pathname) ||
        /^\/api\/(?:checkout(?:\/[a-f0-9-]{36}\/(?:payments|cancel))?|demo\/pay\/[a-f0-9-]{36})$/.test(
          pathname
        ) ||
        /^\/api\/support\/tickets(?:\/[1-9]\d{0,9})?$/.test(pathname) ||
        pathname === '/api/restock-alerts');
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== origin || (!signin && !order && !writes.has(pathname)))
        return reply({ code: 'FORBIDDEN' }, 403);
      if (
        pathname !== '/api/auth/logout' &&
        (request.headers.get('content-type') !== 'application/json' ||
          Number(request.headers.get('content-length') ?? Infinity) >
            (pathname.startsWith('/api/support/tickets') ? 12288 : 2048))
      )
        return reply({ code: 'INVALID' }, 400);
    } else if (request.method !== 'GET' || /^\/api\/(webhooks|oidc|open|reseller\/v1)(\/|$)/.test(pathname))
      return reply({ code: 'FORBIDDEN' }, 403);
    const token = request.headers.get('authorization')?.slice(7) ?? '';
    const publicRead =
      request.method === 'GET' &&
      (pathname === '/api/fx' || /^\/api\/shops\/demo-[0-9a-f-]{36}(?:\/articles)?$/.test(pathname));
    if (!signin && !publicRead && !/^[a-f0-9]{64}$/.test(token)) return reply({ code: 'UNAUTHORIZED' }, 401);
    try {
      const client = database(env.DEMO_DATABASE_URL);
      try {
        const root = drizzle(client);
        if (signin) {
          const input = login.safeParse(await request.json().catch(() => null));
          if (!input.success) return reply({ code: 'INVALID' }, 400);
          return await openShop(root, input.data);
        }
        const payment = pathname === '/api/demo/cashier';
        const actor = order || payment ? await session(platformDatabase(root), token) : undefined;
        if (payment && actor) return await cashier(root, actor, request);
        if ((payment || order) && !actor) return reply({ code: 'UNAUTHORIZED' }, 401);
        if (actor && !pathname.endsWith('/claim') && !pathname.endsWith('/refund')) {
          const [allowed] = await reserveDemoAttempt(root, actor.tenant);
          if (!allowed) return reply({ code: 'RATE_LIMITED' }, 429);
        }
        const response =
          actor && pathname.startsWith('/api/demo/pay/')
            ? await settle(root, actor, pathname.slice('/api/demo/pay/'.length))
            : await createApp(root).fetch(request);
        if (actor && response.ok) {
          // 按交易推进时间线，同号重试可接管上次未完成的任务。空闲不查库。
          await withTenant(actor.tenant, async () => {
            for (let i = 0; i < 2; i++) {
              const result = await processNext(tenantDatabase(root), actor.tenant);
              if (result !== 'done') break;
            }
          });
        }
        return response;
      } finally {
        await client.end({ timeout: 1 });
      }
    } catch (error) {
      console.error('演示请求未完成', error instanceof Error ? error.name : 'unknown');
      return reply({ code: 'UNAVAILABLE' }, 503);
    }
  },
};
