import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { post } from '../ledger/index.ts';
import { holdRefund } from './refund-routing.ts';

// 直属邀请人与消费金政策均在下单时取快照。即使分佣计划向下取整为零，也不能再发消费金。
export async function planCredit(tx: Db, tenant: string, id: string) {
  await tx.execute(sql`INSERT INTO credit_plans(tenant,order_id,inviter,version,cents)
 SELECT p.tenant,p.id,r.inviter,c.version,least(nullif(c.maximum_cents,0),floor((select margin from order_charges where tenant=p.tenant and id=p.id)::numeric*c.bps/10000))::bigint
 FROM purchases p JOIN referrals r ON r.tenant=p.tenant AND r.buyer=p.buyer
 JOIN accounts a ON a.tenant=r.tenant AND a.buyer=r.inviter
 CROSS JOIN (SELECT version,bps,minimum_cents,maximum_cents,enabled FROM credit_rates WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1) c
 WHERE p.tenant=${tenant} AND p.id=${id} AND c.enabled AND p.price>=c.minimum_cents AND p.promo_cents=0 AND r.bps=0
 AND a.role='member' AND NOT a.suspended AND a.password_hash<>'guest'
 AND (select margin from order_charges where tenant=p.tenant and id=p.id)::numeric*c.bps>=10000
 AND NOT EXISTS(SELECT 1 FROM commission_plan cp WHERE cp.tenant=p.tenant AND cp.purchase=p.id)`);
}

export async function creditReward(tx: Db, tenant: string, id: string, reverse = false) {
  const [row] = await tx.execute<{ inviter: string; cents: string }>(
    sql`SELECT inviter,cents::text FROM credit_plans WHERE tenant=${tenant} AND order_id=${id}`
  );
  if (!row) return;
  const account = `promo:${row.inviter}`;
  // 若原奖励已使用，冲正产生的负值只能由后续消费金抵扣。
  await post(
    tx,
    tenant,
    `${reverse ? 'promo_revoke' : 'promo_reward'}:${id}`,
    reverse ? account : 'promo_expense',
    reverse ? 'promo_expense' : account,
    BigInt(row.cents)
  );
}
export async function spendCredit(tx: Db, tenant: string, buyer: string, id: string, value: bigint) {
  const account = `promo:${buyer}`;
  const [row] = await tx.execute<{ available: string | null }>(
    sql`SELECT lock_ledger_balance(${tenant},${account})::text AS available`
  );
  if (BigInt(row.available ?? '0') < value) return false;
  await post(tx, tenant, `promo_spend:${id}`, account, 'unearned', value);
  return true;
}
export async function refundSplit(
  tx: Db,
  tenant: string,
  buyer: string,
  id: string,
  total: bigint,
  credit: bigint,
  claimed = false
) {
  const [sale] = await tx.execute<{ from_collection: boolean }>(
    sql`select from_collection from purchases where tenant=${tenant} and id=${id}`
  );
  const debit = claimed ? 'sales' : 'unearned';
  await post(
    tx,
    tenant,
    `${claimed ? 'reversal' : 'refund'}:${id}`,
    debit,
    sale?.from_collection ? `collection_pending:${id}` : `wallet:${buyer}`,
    total - credit
  );
  await holdRefund(tx, tenant, { order: id });
  if (credit > 0n)
    await post(
      tx,
      tenant,
      `${claimed ? 'promo_reverse' : 'promo_refund'}:${id}`,
      debit,
      `promo:${buyer}`,
      credit
    );
}
