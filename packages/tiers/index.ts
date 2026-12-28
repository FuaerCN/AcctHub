import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { lockAgent, offset } from '../finance/reversals.ts';
import { post } from '../ledger/index.ts';

type Actor = { tenant: string; buyer: string };
const level = z.int().min(1).max(3);
const version = z.int().min(0).max(2147483646);
const cents = z.string().regex(/^[1-9]\d{0,7}$/);
const bps = z.int().min(0).max(10000);
export const config = z.strictObject({ level, version, enabled: z.boolean(), cents, bps, discountBps: bps });
export const command = z.strictObject({
  level,
  version,
  requestId: z.uuid().toLowerCase(),
  expectedCents: cents,
  confirmed: z.literal(true),
});
export class TierError extends Error {}
type Account = { role: string; guest: boolean };
async function account(tx: Db, { tenant, buyer }: Actor, lock = false) {
  const [a] = await tx.execute<Account>(
    sql`SELECT role,password_hash='guest' AS guest FROM accounts WHERE tenant=${tenant} AND buyer=${buyer} AND NOT suspended ${lock ? sql`FOR UPDATE` : sql``}`
  );
  if (!a) throw new TierError('FORBIDDEN');
  return a;
}
async function status(tx: Db, { tenant, buyer }: Actor, role: string) {
  const [row] = await tx.execute<{
    level: number;
    discount: number;
  }>(sql`SELECT greatest(${role === 'agent' ? 1 : 0}::int,max(level),(select level from branch_controls where tenant=${tenant} and buyer=${buyer})) AS level,
 effective_discount(${tenant},${buyer}) AS discount FROM tier_upgrades WHERE tenant=${tenant} AND buyer=${buyer}`);
  return row;
}
export function overview(db: Db, user: Actor) {
  return db.transaction(
    async (tx) => {
      const { role, guest } = await account(tx, user);
      const current = await status(tx, user, role);
      const levels =
        await tx.execute(sql`SELECT DISTINCT ON(level) level,version,enabled,cents::text,bps,discount_bps AS "discountBps"
 FROM tier_configs WHERE tenant=${user.tenant} ORDER BY level,version DESC`);
      const history =
        await tx.execute(sql`SELECT level,cents::text,created_at AS at,request_id AS id FROM tier_upgrades
 WHERE tenant=${user.tenant} AND buyer=${user.buyer} ORDER BY level`);
      return {
        ...current,
        admin: role === 'admin',
        guest,
        levels: levels.filter((x) => role === 'admin' || x.enabled),
        history,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
export function configure(db: Db, user: Actor, data: z.infer<typeof config>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relations:${user.tenant}`},0))`);
    if ((await account(tx, user, true)).role !== 'admin') throw new TierError('FORBIDDEN');
    if (data.enabled && data.level > 1 && !data.discountBps) throw new TierError('INVALID');
    const rows =
      await tx.execute(sql`INSERT INTO tier_configs(tenant,actor,level,version,enabled,cents,bps,discount_bps)
 SELECT ${user.tenant},${user.buyer},${data.level},${data.version + 1},${data.enabled},${data.cents},${data.bps},${data.discountBps}
 WHERE (SELECT coalesce(max(version),0) FROM tier_configs WHERE tenant=${user.tenant} AND level=${data.level})=${data.version}
 ON CONFLICT DO NOTHING RETURNING version`);
    if (!rows.length) throw new TierError('STALE');
    return { ok: true };
  });
}
export function upgrade(db: Db, user: Actor, cmd: z.infer<typeof command>) {
  const { tenant, buyer } = user;
  return db.transaction(async (tx) => {
    // 与调整直属关系和授予代理共用锁。锁后重读账户及配置，已完成的申请可安全重放。
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relations:${tenant}`},0))`);
    const a = await account(tx, user, true);
    if (a.guest || !['agent', 'member'].includes(a.role)) throw new TierError('FORBIDDEN');
    const [prior] = await tx.execute(
      sql`SELECT buyer,level,version,cents::text FROM tier_upgrades WHERE tenant=${tenant} AND request_id=${cmd.requestId}`
    );
    if (prior) {
      if (
        prior.buyer !== buyer ||
        prior.level !== cmd.level ||
        prior.version !== cmd.version ||
        prior.cents !== cmd.expectedCents
      )
        throw new TierError('CONFLICT');
      return { ok: true };
    }
    const current = await status(tx, user, a.role);
    if (cmd.level !== current.level + 1) throw new TierError('STALE');
    const [tier] = await tx.execute<{
      version: number;
      enabled: boolean;
      cents: string;
      bps: number;
      discount_bps: number;
    }>(sql`SELECT version,enabled,cents::text,bps,discount_bps FROM tier_configs
 WHERE tenant=${tenant} AND level=${cmd.level} ORDER BY version DESC LIMIT 1`);
    if (!tier?.enabled || tier.version !== cmd.version || tier.cents !== cmd.expectedCents)
      throw new TierError('STALE');
    if (cmd.level > 1 && tier.discount_bps <= current.discount) throw new TierError('UNAVAILABLE');
    const [parent] = await tx.execute<{
      parent: string;
    }>(sql`SELECT r.parent FROM agent_relations r JOIN accounts a ON a.tenant=r.tenant AND a.buyer=r.parent
 WHERE r.tenant=${tenant} AND r.buyer=${buyer} AND a.role='agent' AND NOT a.suspended FOR SHARE OF a`);
    const [row] = await tx.execute<{
      reward: string;
    }>(sql`INSERT INTO tier_upgrades(tenant,buyer,level,version,request_id,cents,bps,discount_bps,parent)
 VALUES(${tenant},${buyer},${cmd.level},${tier.version},${cmd.requestId},${tier.cents},${tier.bps},${tier.discount_bps},${parent?.parent ?? null}) RETURNING reward::text`);
    if (parent && row.reward !== '0') await lockAgent(tx, tenant, parent.parent);
    await post(tx, tenant, `tier_fee:${cmd.requestId}`, `wallet:${buyer}`, 'tier_income', BigInt(tier.cents));
    if (a.role === 'member')
      await tx.execute(sql`UPDATE accounts SET role='agent' WHERE tenant=${tenant} AND buyer=${buyer}`);
    if (parent && row.reward !== '0') {
      const event = `tier_reward:${cmd.requestId}`;
      await post(tx, tenant, event, 'commission', `wallet:${parent.parent}`, BigInt(row.reward));
      await offset(tx, tenant, parent.parent, event);
    }
    return { ok: true };
  });
}
