import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { operate } from '../finance/members.ts';
import { credentials } from '../identity/index.ts';
import { hosts } from '../sites/index.ts';
import { type Actor, Conflict } from '../store/index.ts';

const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.hostname())
  .refine(
    (x) => x.includes('.') && !x.endsWith('.') && x.length <= 235 && /[a-z]/.test(x.split('.').at(-1) ?? '')
  );
const hostList = z
  .string()
  .max(1000)
  .refine((v) => v.split(/[,\s]+/).every((h) => !h || hostname.safeParse(h).success));
const basePolicy = z.strictObject({
  main_hostnames: hostList.default(''),
  saas_allow_private_products_global: z.boolean().default(true),
  saas_allow_own_payment_global: z.boolean().default(true),
  private_product_platform_fee_pct: z.literal(0).default(0),
  neutral_base_domain: hostname.or(z.literal('')).default(''),
  saas_cname_target: hostname.or(z.literal('')).default(''),
});
export const policyPatch = z.strictObject({
  revision: z.int().nonnegative().max(2147483646),
  main_hostnames: hostList.optional(),
  saas_allow_private_products_global: z.boolean().optional(),
  saas_allow_own_payment_global: z.boolean().optional(),
  private_product_platform_fee_pct: z.literal(0).optional(),
  neutral_base_domain: hostname.or(z.literal('')).optional(),
  saas_cname_target: hostname.or(z.literal('')).optional(),
});
export async function readPolicy(db: Db, tenant: string) {
  const [row] = await db.execute<{ rules: unknown; revision: number }>(
    sql`select rules,revision from branch_policy where tenant=${tenant}`
  );
  return { ...basePolicy.parse(row?.rules ?? {}), revision: row?.revision ?? 0 };
}
export async function writePolicy(db: Db, a: Actor, input: z.infer<typeof policyPatch>) {
  const { revision, ...patch } = input;
  const current = await readPolicy(db, a.tenant);
  const policy = basePolicy.parse(
    Object.fromEntries(
      Object.keys(basePolicy.shape).map((k) => [
        k,
        patch[k as keyof typeof patch] ?? current[k as keyof typeof current],
      ])
    )
  );
  const rows = await db.execute(sql`insert into branch_policy(tenant,actor,revision,rules)
 select ${a.tenant},${a.buyer},${revision + 1},${JSON.stringify(policy)}::jsonb where ${revision}::int=0 or exists(select from branch_policy where tenant=${a.tenant} and revision=${revision})
 on conflict(tenant) do update set actor=excluded.actor,revision=excluded.revision,rules=excluded.rules where branch_policy.revision=${revision} returning revision`);
  if (!rows.length) throw new Conflict('STALE');
  return { ...policy, revision: revision + 1, ok: true };
}
export const domainInput = z.strictObject({
  slug: credentials.shape.slug,
  hostname,
  is_primary: z.boolean().default(true),
});
export const operation = z.strictObject({
  action: z.enum(['verify', 'primary', 'remove', 'approve', 'revoke', 'sync', 'set_expiry']),
  expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
  note: z.string().trim().max(300).optional(),
});
const active = sql`d.verified and d.approved_at is not null and not d.revoked and (d.expires_at is null or d.expires_at>now())`;
const selectDomains = sql`select d.id,d.branch,d.agent,t.slug as agent_slug,t.brand as agent_brand,d.hostname,d.token as verification_token,d.primary_host as is_primary,
 case when d.revoked then 'revoked' when d.expires_at<=now() then 'expired' when not d.verified then 'pending_dns' when d.approved_at is null then 'pending_review' else 'active' end as status,
 d.approved_at as authorized_at,d.expires_at,d.note as error_message,d.created_at,d.updated_at
 from branch_domains d join branches b on b.branch=d.branch join branch_directory t on t.tenant=b.branch`;
export async function domains(db: Db, a: Actor, slug?: string) {
  const policy = await readPolicy(db, a.tenant);
  const items = await db.execute(
    sql`${selectDomains} where d.tenant=${a.tenant} and not d.removed and (${slug ?? null}::text is null or t.slug=${slug ?? null}) and (${a.role === 'admin'} or d.agent=${a.buyer}) order by d.primary_host desc,d.id`
  );
  return {
    items,
    quota: { allow_custom_domain: true, max_custom_domains: 10, used_custom_domains: items.length },
    domain_config: {
      neutral_base_domain: policy.neutral_base_domain,
      saas_cname_target: policy.saas_cname_target,
      cf_saas_enabled: false,
    },
  };
}
function protectedHost(host: string, policy: z.infer<typeof basePolicy>) {
  const origin = process.env.STORE_ORIGIN;
  return (
    Object.hasOwn(hosts(), host) ||
    host === policy.saas_cname_target ||
    host === policy.neutral_base_domain ||
    policy.main_hostnames
      .toLowerCase()
      .split(/[,\s]+/)
      .includes(host) ||
    (!!origin && new URL(origin).hostname === host)
  );
}
export async function bind(db: Db, a: Actor, input: z.infer<typeof domainInput>) {
  return db.transaction(async (tx) => {
    const { tenant, buyer } = a;
    const [branch] = await tx.execute<{ id: string }>(
      sql`select b.branch as id, pg_advisory_xact_lock(hashtextextended(${`domains:${tenant}:${buyer}`},0)) from branches b join branch_directory t on t.tenant=b.branch where b.parent=${tenant} and b.agent=${buyer} and t.slug=${input.slug}`
    );
    if (!branch || protectedHost(input.hostname, await readPolicy(tx, tenant))) throw new Conflict('INVALID');
    const [{ n }] = await tx.execute<{ n: number }>(
      sql`select count(*)::int n from branch_domains where tenant=${tenant} and agent=${buyer} and branch=${branch.id} and not removed`
    );
    if (n >= 10) throw new Conflict('CONFLICT');
    const [row] = await tx.execute<{ id: number }>(
      sql`insert into branch_domains(tenant,agent,branch,hostname,primary_host) values(${tenant},${buyer},${branch.id},${input.hostname},${n === 0 && input.is_primary}) on conflict do nothing returning id`
    );
    if (!row) throw new Conflict('CONFLICT');
    const [domain] = await tx.execute(sql`${selectDomains} where d.id=${row.id}`);
    return { ok: true, domain, message: '' };
  });
}
type Lookup = (hostname: string) => Promise<string[][]>;
export async function changeDomain(
  db: Db,
  a: Actor,
  id: number,
  input: z.infer<typeof operation>,
  lookup: Lookup
) {
  const { tenant, buyer } = a;
  const { action } = input;
  const admin = a.role === 'admin';
  if (
    admin !== ['approve', 'revoke', 'sync', 'set_expiry'].includes(action) ||
    (!admin && a.role !== 'agent')
  )
    throw new Conflict('FORBIDDEN');
  const where = sql`d.tenant=${tenant} and d.id=${id} and not d.removed and (${admin} or d.agent=${buyer})`;
  const [record] = await db.execute<{
    hostname: string;
    verification_token: string;
    branch: string;
    agent: string;
  }>(sql`${selectDomains} where ${where}`);
  if (!record) throw new Conflict('NOT_FOUND');
  if (['verify', 'sync', 'approve'].includes(action)) {
    if (protectedHost(record.hostname, await readPolicy(db, tenant))) throw new Conflict('INVALID');
    const answers = await lookup(`_accthub-verify.${record.hostname}`).catch(() => []);
    if (!answers.some((parts) => parts.join('') === record.verification_token)) throw new Conflict('INVALID');
  }
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`domains:${tenant}:${record.agent}`},0))`
    );
    const [current] = await tx.execute<{ active: boolean; revoked: boolean }>(
      sql`select (${active}) active,d.revoked from branch_domains d where ${where} and d.token=${record.verification_token} for update`
    );
    if (!current) throw new Conflict('STALE');
    if (action === 'primary') {
      if (!current.active) throw new Conflict('INVALID');
      await tx.execute(
        sql`update branch_domains set primary_host=false where tenant=${tenant} and agent=${buyer} and branch=${record.branch} and primary_host and not removed`
      );
    }
    if (current.revoked && action !== 'remove' && action !== 'approve') throw new Conflict('CONFLICT');
    const patch =
      action === 'remove'
        ? sql`removed=true,primary_host=false`
        : action === 'primary'
          ? sql`primary_host=true`
          : action === 'approve'
            ? sql`approved_at=clock_timestamp(),verified=true,revoked=false`
            : action === 'revoke'
              ? sql`revoked=true,verified=false,primary_host=false,token=gen_random_uuid()`
              : action === 'set_expiry'
                ? sql`expires_at=${input.expires_at ?? null}`
                : sql`verified=true`;
    await tx.execute(
      sql`update branch_domains d set ${patch},updated_at=clock_timestamp(),note=coalesce(${input.note ?? null},note) where ${where}`
    );
    const [domain] = await tx.execute(sql`${selectDomains} where d.id=${id}`);
    return { ok: true, domain, status: domain.status, message: '' };
  });
}
export async function resolveDomain(db: Db, host: string) {
  const [item] = await db.execute<{
    slug: string | null;
  }>(sql`select case when (${active}) and not d.removed and not a.suspended then t.slug end as slug
 from branch_domains d join branches b on b.branch=d.branch
 join branch_directory t on t.tenant=b.branch join accounts a on (a.tenant,a.buyer)=(b.parent,b.agent)
 where d.hostname=${host} and d.approved_at is not null order by (not d.removed and not d.revoked) desc,d.id desc limit 1`);
  return item?.slug;
}
export async function activeHosts(db: Db, a: Actor) {
  return db.execute<{ slug: string; hostname: string }>(
    sql`select t.slug,d.hostname from branch_domains d join branches b on b.branch=d.branch join branch_directory t on t.tenant=b.branch where d.tenant=${a.tenant} and not d.removed and (${a.role === 'admin'} or d.agent=${a.buyer}) and ${active} order by d.primary_host desc,d.id`
  );
}

export const plugin = z.enum(['stripe', 'alipay_f2f', 'epay', 'usdt_trc20']);
export async function permissions(db: Db, tenant: string) {
  const [row] = await db.execute<{ payments: boolean; products: boolean }>(sql`select
 not a.suspended and coalesce((p.rules->>'saas_allow_own_payment_global')::boolean,true) and coalesce(c.allow_payment,true) as payments,
 not a.suspended and coalesce((p.rules->>'saas_allow_private_products_global')::boolean,true) and coalesce(c.allow_private,true) as products
 from branches b join accounts a on (a.tenant,a.buyer)=(b.parent,b.agent)
 left join branch_policy p on p.tenant=b.parent left join branch_controls c on (c.tenant,c.buyer)=(b.parent,b.agent)
 where b.branch=${tenant}`);
  return row ?? { payments: true, products: true };
}
export async function paymentState(db: Db, tenant: string) {
  return db.execute<{ provider: string; enabled: boolean; updated_at: string }>(
    sql`select provider,enabled,updated_at from branch_payments where tenant=${tenant}`
  );
}
export async function changePayment(db: Db, a: Actor, provider: string, enabled: boolean) {
  await db.execute(sql`insert into branch_payments(tenant,provider,enabled,actor) values(${a.tenant},${provider},${enabled},${a.buyer})
 on conflict(tenant,provider) do update set enabled=excluded.enabled,actor=excluded.actor,updated_at=clock_timestamp()`);
  return { ok: true };
}
const override = z.union([z.literal(0), z.literal(1), z.null()]).optional();
export const controlInput = z.strictObject({
  buyer: z.uuid(),
  extra_levels: z.int().min(0).max(31).optional(),
  shop_limit: z.int().min(0).max(100).optional(),
  status: z.enum(['active', 'disabled', 'suspended']).optional(),
  tier_id: z.int().min(1).max(3).optional(),
  allow_private_products_override: override,
  allow_own_payment_override: override,
});
export function controlAgent(db: Db, a: Actor, input: z.infer<typeof controlInput>) {
  return db.transaction(async (tx) => {
    const { tenant } = a;
    const { buyer, status, tier_id: level } = input;
    const admin = a.role === 'admin';
    if (
      !admin &&
      (a.role !== 'agent' ||
        input.shop_limit !== undefined ||
        input.extra_levels !== undefined ||
        input.allow_private_products_override !== undefined ||
        input.allow_own_payment_override !== undefined)
    )
      throw new Conflict('FORBIDDEN');
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`relations:${tenant}`},0))`);
    const [row] = await tx.execute<{
      email: string;
      suspended: boolean;
      action_version: number;
      frozen_version: number | null;
      actor: string | null;
      paid: number;
    }>(sql`
 select a.email,a.suspended,a.action_version,c.actor,c.frozen_version,(select coalesce(max(level),1) from tier_upgrades where tenant=a.tenant and buyer=a.buyer) as paid
 from accounts a left join branch_controls c using(tenant,buyer)
 where a.tenant=${tenant} and a.buyer=${buyer} and a.role='agent' and a.buyer<>${a.buyer}
 and (${admin} or exists(select from agent_relations where tenant=a.tenant and buyer=a.buyer and parent=${a.buyer})) for update of a`);
    if (!row) throw new Conflict('FORBIDDEN');
    if (level) {
      const [allowed] =
        await tx.execute(sql`select 1 from (select enabled from tier_configs where tenant=${tenant} and level=${level} order by version desc limit 1) c
 where enabled and (${admin} or ${level}<= (select coalesce(max(level),1) from tier_upgrades where tenant=${tenant} and buyer=${a.buyer}))`);
      if (!allowed || level < row.paid) throw new Conflict('INVALID');
    }
    if (!admin && row.suspended && (row.actor !== a.buyer || row.frozen_version !== row.action_version))
      throw new Conflict('FORBIDDEN');
    const change = status !== undefined && row.suspended !== (status !== 'active');
    if (change) {
      const applied = await operate(tx, a, {
        email: row.email,
        buyer,
        version: row.action_version,
        requestId: randomUUID(),
        action: status === 'active' ? 'resume' : 'freeze',
        cents: '0',
        reason: '代理管理',
      });
      if (!applied) throw new Conflict('STALE');
    }
    const privateFlag = input.allow_private_products_override;
    const paymentFlag = input.allow_own_payment_override;
    await tx.execute(sql`insert into branch_controls(tenant,buyer,actor,extra_levels,shop_limit,level,allow_private,allow_payment,frozen_version)
 values(${tenant},${buyer},${a.buyer},${input.extra_levels ?? 0},${input.shop_limit ?? 1},${level ?? null},${privateFlag == null ? null : !!privateFlag},${paymentFlag == null ? null : !!paymentFlag},${change && status !== 'active' ? row.action_version + 1 : null})
 on conflict(tenant,buyer) do update set actor=excluded.actor,extra_levels=coalesce(${input.extra_levels ?? null}::int,branch_controls.extra_levels),shop_limit=coalesce(${input.shop_limit ?? null}::int,branch_controls.shop_limit),level=coalesce(excluded.level,branch_controls.level),
 allow_private=case when ${privateFlag !== undefined} then excluded.allow_private else branch_controls.allow_private end,
 allow_payment=case when ${paymentFlag !== undefined} then excluded.allow_payment else branch_controls.allow_payment end,
 frozen_version=case when ${change} then excluded.frozen_version else branch_controls.frozen_version end`);
    return { ok: true };
  });
}
