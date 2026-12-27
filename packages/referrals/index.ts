import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { creditCap } from '../finance/credits.ts';
import { FinanceConflict, relate } from '../finance/index.ts';
import { Conflict } from '../store/conflict.ts';
import { priceWithCoupon } from '../store/promotions.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
const rate = (tenant: string) =>
  sql`coalesce((select bps from referral_rates where tenant=${tenant} order by id desc limit 1),0)`;

export async function referrals(db: Db, { tenant, buyer }: Subject) {
  const [row] = await db.execute<{ invite: string; bps: number; count: number }>(sql`
 select invite_code as invite,${rate(tenant)} as bps,
 (select count(*)::int from referrals where tenant=${tenant} and inviter=${buyer}) as count
 from accounts where tenant=${tenant} and buyer=${buyer}`);
  const [policy] = await db.execute<{ version: number; bps: number }>(
    sql`SELECT version,bps FROM credit_rates WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1`
  );
  const net = await credits(db, tenant, buyer);
  const lines =
    await db.execute(sql`SELECT event,delta::text,posted_at AS at FROM ledger_lines JOIN ledger_entries USING(tenant,event)
   WHERE tenant=${tenant} AND account=${`promo:${buyer}`} ORDER BY posted_at DESC,event LIMIT 20`);
  return {
    ...row,
    credit: String(net > 0n ? net : 0n),
    pending: String(net < 0n ? -net : 0n),
    creditBps: policy?.bps ?? 0,
    version: policy?.version ?? 0,
    lines,
  };
}
export async function configure(db: Db, { tenant, buyer }: Subject, bps: number) {
  await db.execute(sql`insert into referral_rates(tenant,owner_id,bps) values(${tenant},${buyer},${bps})`);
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
export async function setCreditRate(db: Db, actor: Subject, bps: number, version: number) {
  const result = await db.execute(sql`INSERT INTO credit_rates(tenant,version,actor,bps)
 SELECT ${actor.tenant},${version + 1},${actor.buyer},${bps}
 WHERE (SELECT coalesce(max(version),0) FROM credit_rates WHERE tenant=${actor.tenant})=${version}
 ON CONFLICT DO NOTHING RETURNING version`);
  if (!result.length) throw new Conflict('STALE');
}
export async function preview(db: Db, actor: Subject, sku: string, coupon?: string) {
  const { tenant, buyer } = actor;
  return db.transaction(
    async (tx) => {
      const [offer] = await tx.execute<{
        price: string;
        cost: string;
      }>(sql`SELECT retail_price(tenant,${buyer},price,cost,member_bps)::text AS price,cost::text FROM offers
 WHERE tenant=${tenant} AND sku=${sku} AND published AND NOT restricted AND available>0`);
      if (!offer) throw new Conflict('SOLD_OUT');
      const price = coupon ? await priceWithCoupon(tx, actor, sku, coupon) : offer.price;
      const cap = creditCap(BigInt(price), BigInt(offer.cost));
      const net = await credits(tx, tenant, buyer);
      if (net <= 0n || cap === 0n) return { price, maximum: '0' };
      return { price, maximum: net < cap ? net.toString() : cap.toString() };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
