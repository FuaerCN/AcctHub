import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { balance, post } from '../ledger/index.ts';
import { allocate } from '../money/index.ts';
import { bindPayout, markPaid, release } from './payout.ts';
import { FinanceConflict, lockAgent, offset, outstanding } from './reversals.ts';

type Db = PostgresJsDatabase;
type Principal = { tenant: string; buyer: string };

export { FinanceConflict };

/** 同一条递归查询读取整条代理链，快照包含零分的受益人。 */
export async function plan(tx: Db, tenant: string, buyer: string, orderId: string) {
  const rows = await tx.execute<{ parent: string; bps: number; depth: number }>(sql`
    WITH RECURSIVE chain AS (
      SELECT parent,bps,1 AS depth FROM agent_relations WHERE tenant=${tenant} AND buyer=${buyer}
      UNION ALL
      SELECT r.parent,r.bps,c.depth+1 FROM chain c
        JOIN agent_relations r ON r.tenant=${tenant} AND r.buyer=c.parent WHERE c.depth<=32
    ) SELECT * FROM chain ORDER BY depth`);
  if (!rows.length) return;
  const remainder = 10000 - rows.reduce((sum, row) => sum + row.bps, 0);
  if (rows.length > 32 || remainder < 0 || rows.some((r) => r.parent === buyer)) throw new FinanceConflict();
  const [charge] = await tx.execute<{ margin: string }>(
    sql`select margin::text from order_charges where tenant=${tenant} and id=${orderId}`
  );
  if (!charge || BigInt(charge.margin) < 0n) throw new FinanceConflict();
  const shares = allocate(BigInt(charge.margin), [
    ...rows.map((r) => ({ key: r.parent, weight: BigInt(r.bps) })),
    { key: 'platform', weight: BigInt(remainder) },
  ]);
  const values = rows.map((r) => {
    const share = shares.find((s) => s.key === r.parent);
    if (!share) throw new FinanceConflict();
    return sql`(${tenant},${orderId},${r.parent},${r.depth},${r.bps},${share.cents.toString()})`;
  });
  await tx.execute(sql`INSERT INTO commission_plan(tenant,purchase,beneficiary,depth,bps,cents)
    VALUES ${sql.join(values, sql`,`)}`);
}

export async function settle(tx: Db, tenant: string, orderId: string) {
  const rows = await tx.execute<{ beneficiary: string; cents: string }>(sql`
    SELECT beneficiary,cents::text FROM commission_plan WHERE tenant=${tenant} AND purchase=${orderId}
    AND cents>0 ORDER BY beneficiary`);
  // 在第一笔佣金锁定公共科目前，一次按受益人顺序取得所有提现锁。
  for (const row of rows) await lockAgent(tx, tenant, row.beneficiary);
  for (const row of rows) {
    await post(
      tx,
      tenant,
      `commission:${orderId}:${row.beneficiary}`,
      'commission',
      `wallet:${row.beneficiary}`,
      BigInt(row.cents)
    );
    await offset(tx, tenant, row.beneficiary, `commission:${orderId}:${row.beneficiary}`);
  }
}

export function relate(db: Db, tenant: string, input: { email: string; parent: string | null; bps: number }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relations:${tenant}`},0))`);
    const [child] = await tx.execute<{ buyer: string }>(
      sql`SELECT buyer FROM accounts WHERE tenant=${tenant} AND email=${input.email}`
    );
    if (!child) return false;
    if (!input.parent) {
      await tx.execute(sql`DELETE FROM agent_relations WHERE tenant=${tenant} AND buyer=${child.buyer}`);
      return true;
    }
    const [parent] = await tx.execute<{ buyer: string }>(sql`SELECT buyer FROM accounts WHERE tenant=${tenant}
      AND email=${input.parent} AND role='agent' FOR SHARE`);
    if (!parent) return false;
    if (parent.buyer === child.buyer || input.bps === 0) throw new FinanceConflict();
    await tx.execute(sql`INSERT INTO agent_relations VALUES (${tenant},${child.buyer},${parent.buyer},${input.bps})
      ON CONFLICT (tenant,buyer) DO UPDATE SET parent=excluded.parent,bps=excluded.bps`);
    // 修改上级后，同时检查新祖先与整个下级树的组合。递归上限确保非法环也能终止。
    const [invalid] = await tx.execute(sql`
      WITH RECURSIVE up AS (
        SELECT parent,bps,1 AS depth FROM agent_relations WHERE tenant=${tenant} AND buyer=${child.buyer}
        UNION ALL
        SELECT r.parent,r.bps+u.bps,u.depth+1 FROM up u JOIN agent_relations r ON r.tenant=${tenant}
          AND r.buyer=u.parent WHERE u.depth<=32
      ), down AS (
        SELECT ${child.buyer}::uuid AS buyer,0 AS bps,0 AS depth
        UNION ALL
        SELECT r.buyer,r.bps+d.bps,d.depth+1 FROM down d JOIN agent_relations r ON r.tenant=${tenant}
          AND r.parent=d.buyer WHERE d.depth<=32
      )
      SELECT 1 FROM (SELECT max(depth) AS depth,max(bps) AS bps FROM up) u,
        (SELECT max(depth) AS depth,max(bps) AS bps FROM down) d
      WHERE u.depth+d.depth>32 OR u.bps+d.bps>10000`);
    if (invalid) throw new FinanceConflict();
    return true;
  });
}

/** 仅已到账佣金可提现，扣除正在处理或已打款的申请，且始终受钱包余额限制。 */
export async function withdrawable(db: Db, { tenant, buyer }: Principal) {
  const wallet = `wallet:${buyer}`;
  const [row] = await db.execute<{ available: string }>(sql`
    SELECT (coalesce(sum(cents),0)-(SELECT coalesce(sum(cents),0) FROM commission_debts
      WHERE tenant=${tenant} AND beneficiary=${buyer})-(SELECT coalesce(sum(cents),0) FROM withdrawals
      WHERE tenant=${tenant} AND buyer=${buyer} AND state<>'rejected'))::text AS available
    FROM ledger_entries WHERE tenant=${tenant} AND credit=${wallet} AND debit='commission'`);
  const value = BigInt(row.available);
  const funds = (await balance(db, tenant, wallet)) - (await outstanding(db, tenant, buyer));
  if (value <= 0n || funds <= 0n) return 0n;
  return value < funds ? value : funds;
}

export function requestWithdrawal(db: Db, actor: Principal, requestId: string, cents: bigint) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    await lockAgent(tx, tenant, buyer);
    const [prior] = await tx.execute<{ cents: string }>(sql`SELECT cents::text FROM withdrawals
      WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${requestId}`);
    if (prior) {
      if (BigInt(prior.cents) !== cents) throw new FinanceConflict();
      return;
    }
    if (cents > (await withdrawable(tx, actor))) throw new FinanceConflict();
    await offset(tx, tenant, buyer, `withdraw-request:${requestId}`);
    if ((await outstanding(tx, tenant, buyer)) !== 0n) throw new FinanceConflict();
    const [row] = await tx.execute<{ id: string }>(sql`INSERT INTO withdrawals(tenant,buyer,request_id,cents)
      VALUES (${tenant},${buyer},${requestId},${cents.toString()}) RETURNING id`);
    await post(tx, tenant, `withdraw:${row.id}`, `wallet:${buyer}`, 'payout_pending', cents);
  });
}

export function review(
  db: Db,
  { tenant, buyer }: Principal,
  id: string,
  action: 'approve' | 'reject' | 'pay',
  reference: string | null
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      buyer: string;
      state: string;
      cents: string;
      reference: string | null;
    }>(sql`
      SELECT buyer,state,cents::text,reference FROM withdrawals WHERE tenant=${tenant} AND id=${id} FOR UPDATE`);
    if (!row) return false;
    if (row.buyer === buyer) throw new FinanceConflict();
    const target = { approve: 'approved', reject: 'rejected', pay: 'paid' }[action];
    const order = { tenant, id, buyer: row.buyer, cents: row.cents };
    const [gateway] = await tx.execute(
      sql`select state from payout_requests where tenant=${tenant} and id=${id}`
    );
    if (gateway && (action === 'pay' || (action === 'reject' && gateway.state === 'unknown')))
      throw new FinanceConflict();
    if (row.state === target && row.reference === reference) return true;
    await lockAgent(tx, tenant, row.buyer);
    if (action !== 'reject') {
      await offset(tx, tenant, row.buyer, `${action}:${id}`);
      if ((await outstanding(tx, tenant, row.buyer)) !== 0n) throw new FinanceConflict();
    }
    if (action === 'pay') {
      if (row.state !== 'approved' || !reference) throw new FinanceConflict();
      await markPaid(tx, order, buyer, reference);
    } else {
      if (row.state !== 'pending' && !(row.state === 'approved' && action === 'reject'))
        throw new FinanceConflict();
      await tx.execute(sql`UPDATE withdrawals SET state=${target},reviewer=${buyer},reviewed_at=clock_timestamp(),
        approved_by=CASE WHEN ${action === 'approve'} THEN ${buyer}::uuid ELSE approved_by END,
        approved_at=CASE WHEN ${action === 'approve'} THEN clock_timestamp() ELSE approved_at END
        WHERE tenant=${tenant} AND id=${id}`);
      if (action === 'reject') {
        if (gateway)
          await tx.execute(
            sql`update payout_requests set state='cancelled',resolved_at=clock_timestamp() where id=${id}`
          );
        await release(tx, order);
      } else await bindPayout(tx, order);
    }
    return true;
  });
}
