import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { FinanceConflict, relate } from '../finance/index.ts';
import { Conflict } from '../store/conflict.ts';
import { previewSale } from '../store/promotions.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
const rate = (tenant: string) =>
  sql`coalesce((select bps from referral_rates where tenant=${tenant} order by id desc limit 1),0)`;

export async function referrals(db: Db, { tenant, buyer }: Subject) {
  const [row] = await db.execute<{ invite: string; bps: number; count: number }>(sql`
 select invite_code as invite,${rate(tenant)} as bps,
 (select count(*)::int from referrals where tenant=${tenant} and inviter=${buyer}) as count
 from accounts where tenant=${tenant} and buyer=${buyer}`);
  const [policy] = await db.execute<{
    version: number;
    bps: number;
    minimum: string;
    maximum: string;
    enabled: boolean;
  }>(
    sql`SELECT version,bps,enabled,minimum_cents::text AS minimum,maximum_cents::text AS maximum FROM credit_rates WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1`
  );
  const net = await credits(db, tenant, buyer);
  const lines =
    await db.execute(sql`SELECT event,delta::text,posted_at AS at FROM ledger_lines JOIN ledger_entries USING(tenant,event)
   WHERE tenant=${tenant} AND account=${`promo:${buyer}`} ORDER BY posted_at DESC,event LIMIT 20`);
  return {
    ...row,
    credit: String(net > 0n ? net : 0n),
    pending: String(net < 0n ? -net : 0n),
    creditBps: policy?.enabled ? policy.bps : 0,
    creditPolicy: policy ?? { version: 0, bps: 0, enabled: false, minimum: '0', maximum: '0' },
    version: policy?.version ?? 0,
    lines,
  };
}
export async function configure(db: Db, { tenant, buyer }: Subject, bps: number) {
  await db.execute(sql`insert into referral_rates(tenant,owner_id,bps) values(${tenant},${buyer},${bps})`);
}

/** 只展示本人消费金，返佣按下单时的政策快照展示。冲正与消费分别统计。 */
export function referralHistory(db: Db, actor: Subject, rewards = 0, transactions = 0) {
  const { tenant, buyer } = actor;
  const account = `promo:${buyer}`;
  return db.transaction(
    async (tx) => {
      const [profile] = await tx.execute(sql`
      SELECT a.invite_code AS invite,t.slug,a.role,
       (SELECT count(*)::int FROM referrals WHERE tenant=a.tenant AND inviter=a.buyer) AS count,
       coalesce((SELECT CASE WHEN enabled THEN bps ELSE 0 END FROM credit_rates WHERE tenant=a.tenant ORDER BY version DESC LIMIT 1),0) AS bps,
       coalesce((SELECT sum(delta) FROM ledger_lines WHERE tenant=a.tenant::text AND account=${account}
        AND split_part(event,':',1) IN ('promo_reward','promo_revoke')),0)::text AS settled
      FROM accounts a JOIN tenants t ON t.tenant=a.tenant WHERE a.tenant=${tenant} AND a.buyer=${buyer}`);
      const available = await credits(tx, tenant, buyer);
      const orders = await tx.execute(sql`
      SELECT right(c.order_id::text,12) AS reference,p.price::text AS price,c.cents::text AS cents,r.bps,e.posted_at AS at,
        EXISTS(SELECT 1 FROM ledger_entries v WHERE v.tenant=e.tenant AND v.event='promo_revoke:'||c.order_id AND v.debit=${account}) AS revoked
      FROM credit_plans c JOIN credit_rates r ON r.tenant=c.tenant AND r.version=c.version
      JOIN purchases p ON p.tenant=c.tenant AND p.id=c.order_id
      JOIN ledger_entries e ON e.tenant=c.tenant::text AND e.event='promo_reward:'||c.order_id AND e.credit=${account}
      WHERE c.tenant=${tenant} AND c.inviter=${buyer}
      ORDER BY e.posted_at DESC,e.event DESC LIMIT 21 OFFSET ${rewards}`);
      const lines = await tx.execute(sql`
      SELECT split_part(event,':',1) AS kind,right(event,12) AS reference,posted_at AS at,delta::text,
        (sum(delta) OVER (ORDER BY posted_at,event ROWS UNBOUNDED PRECEDING))::text AS balance
      FROM ledger_lines JOIN ledger_entries USING(tenant,event)
      WHERE tenant=${tenant} AND account=${account}
      ORDER BY posted_at DESC,event DESC LIMIT 21 OFFSET ${transactions}`);
      return {
        ...profile,
        available: available.toString(),
        orders: orders.slice(0, 20),
        lines: lines.slice(0, 20),
        nextOrders: orders.length > 20 ? rewards + 20 : null,
        nextLines: lines.length > 20 ? transactions + 20 : null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

// 仅在注册新账户的事务中调用。共用管理端关系锁与分佣链校验。
export async function bindReferral(
  tx: Db,
  { tenant, buyer, email }: Subject & { email: string },
  invite: string
) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`relations:${tenant}`},0))`);
  const [owner] = await tx.execute<{ buyer: string; email: string; bps: number }>(sql`
 select buyer,email,case when role='agent' then ${rate(tenant)} else 0 end as bps from accounts
 where tenant=${tenant} and invite_code=${invite} and buyer<>${buyer}
 and not exists(select 1 from agent_relations where tenant=${tenant} and buyer=${buyer})
 for share`);
  if (!owner) throw new Conflict('UNAVAILABLE');
  const bound = await tx.execute(sql`insert into referrals(tenant,buyer,inviter,bps)
 values(${tenant},${buyer},${owner.buyer},${owner.bps}) on conflict do nothing returning buyer`);
  if (!bound.length) throw new Conflict('CONFLICT');
  if (owner.bps > 0) {
    try {
      if (!(await relate(tx, tenant, { email, parent: owner.email, bps: owner.bps })))
        throw new Conflict('UNAVAILABLE');
    } catch (error) {
      if (error instanceof FinanceConflict) throw new Conflict('UNAVAILABLE');
      throw error;
    }
  }
}

async function credits(db: Db, tenant: string, buyer: string) {
  const [amount] = await db.execute<{ cents: string }>(
    sql`SELECT cents::text FROM ledger_balances WHERE tenant=${tenant} AND account=${`promo:${buyer}`}`
  );
  return BigInt(amount?.cents ?? 0);
}
export async function setCreditRate(
  db: Db,
  actor: Subject,
  bps: number,
  version: number,
  limits?: { minimum: string; maximum: string; enabled: boolean }
) {
  const result =
    await db.execute(sql`INSERT INTO credit_rates(tenant,version,actor,bps,minimum_cents,maximum_cents,enabled)
 SELECT ${actor.tenant},${version + 1},${actor.buyer},${bps},coalesce(${limits?.minimum ?? null}::bigint,(select minimum_cents from credit_rates where tenant=${actor.tenant} and version=${version}),0),coalesce(${limits?.maximum ?? null}::bigint,(select maximum_cents from credit_rates where tenant=${actor.tenant} and version=${version}),0),${limits?.enabled ?? bps > 0}
 WHERE (SELECT coalesce(max(version),0) FROM credit_rates WHERE tenant=${actor.tenant})=${version}
 ON CONFLICT DO NOTHING RETURNING version`);
  if (!result.length) throw new Conflict('STALE');
}
export async function preview(db: Db, actor: Subject, sku: string, coupon?: string) {
  const { tenant, buyer } = actor;
  return db.transaction(
    async (tx) => {
      const { price, cap } = await previewSale(tx, actor, sku, coupon);
      const net = await credits(tx, tenant, buyer);
      if (net <= 0n || cap === 0n) return { price, maximum: '0' };
      return { price, maximum: net < cap ? net.toString() : cap.toString() };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
