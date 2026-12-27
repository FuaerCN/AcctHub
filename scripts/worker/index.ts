import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { createApp } from '../../apps/api/app.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { issueSession, session } from '../../packages/identity/index.ts';
import { processNext } from '../../packages/jobs/timeline.ts';
import { post } from '../../packages/ledger/index.ts';

type Env = { DEMO_DATABASE_URL: string; DEMO_REVISION?: string };
const login = z.strictObject({
  seed: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(['member', 'admin', 'agent']),
});
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export function actorFor(seed: string, day: string) {
  const hex = digest(`${day}|${seed}`);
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
        }>(sql`insert into accounts(tenant,email,password_hash,role)
      select ${tenant},name||'@example.invalid','-',name from unnest(array['member','admin','agent']) name returning buyer`);
        await tx.execute(sql`insert into offers(tenant,sku,title,price,cost,available) values
        (${tenant},gen_random_uuid(),'Studio',1290,500,3),(${tenant},gen_random_uuid(),'Notes',890,300,2)`);
        await post(tx, tenant, 'opening', 'inventory', 'equity', 2100n);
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
const writes = new Set([
  '/api/auth/logout',
  '/api/quote',
  '/api/referrals/quote',
  '/api/checkout/preflight',
  '/api/assets/favorites',
  '/api/seats/language',
]);
const trade = /^\/api\/orders(?:\/[a-f0-9-]{36}\/(?:claim|refund))?$/;
export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/readyz')
      return reply({ revision: env.DEMO_REVISION, mode: 'demo', configured: !!env.DEMO_DATABASE_URL });
    const signin = pathname === '/api/demo/login' && request.method === 'POST';
    if (!pathname.startsWith('/api/') || !/^[/a-zA-Z0-9_-]+$/.test(pathname))
      return reply({ code: 'NOT_FOUND' }, 404);
    const order = request.method === 'POST' && trade.test(pathname);
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== origin || (!signin && !order && !writes.has(pathname)))
        return reply({ code: 'FORBIDDEN' }, 403);
      if (
        pathname !== '/api/auth/logout' &&
        (request.headers.get('content-type') !== 'application/json' ||
          Number(request.headers.get('content-length') ?? Infinity) > 2048)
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
        const actor = order ? await session(platformDatabase(root), token) : undefined;
        if (order && !actor) return reply({ code: 'UNAUTHORIZED' }, 401);
        if (actor && pathname === '/api/orders') {
          const [allowed] = await reserveDemoAttempt(root, actor.tenant);
          if (!allowed) return reply({ code: 'RATE_LIMITED' }, 429);
        }
        const response = await createApp(root).fetch(request);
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
