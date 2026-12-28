import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';

export const refundProof = z.strictObject({
  originalPayment: z.string().trim().min(1).max(256),
  reference: z.string().trim().min(1).max(256),
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,16}(?:\.\d{1,4})?$/),
  currency: z.enum(['CNY', 'USDT']),
});

// 人工凭据只能与渠道已确认的退款逐项核对，不能修改退款状态或账本。
export async function matchRefundProof(
  db: Db,
  tenant: string,
  orderId: string,
  proof: z.infer<typeof refundProof>
) {
  const [row] = await db.execute<{
    provider: string;
    original: string;
    reference: string;
    units: string;
  }>(sql`
    select f.provider,coalesce(s.payment_id,a.trade_no,t.hash) as original,
      coalesce(s.refund_id,a.refund_id,u.hash) as reference,
      case when f.provider='usdt' then t.units else f.cents end::text as units
    from checkouts h join checkout_payments x on (h.tenant,h.buyer,h.request_id)=(x.tenant,x.buyer,x.checkout_id)
    join checkout_refunds f on (x.tenant,x.buyer,x.request_id)=(f.tenant,f.buyer,f.payment)
    left join stripe_returns s on f.provider='stripe' and s.tenant=f.tenant and s.topup=f.receipt_id
    left join channel_returns a on a.provider=f.provider and a.tenant=f.tenant and a.topup=f.receipt_id
    left join usdt_returns u on f.provider='usdt' and u.tenant=f.tenant and u.topup=f.receipt_id
    left join usdt_topups t on t.tenant=u.tenant and t.id=u.topup
    where h.tenant=${tenant} and h.order_id=${orderId} and x.state='applied' and f.destination='channel'
      and (s.state='succeeded' or a.state='succeeded' or u.state='paid')`);
  if (!row) return false;
  const chain = row.provider === 'usdt';
  const normalize = (value: string) => (chain ? value.toLowerCase().replace(/^0x/, '') : value);
  const [whole, fraction = ''] = proof.amount.split('.');
  const scale = chain ? 4 : 2;
  return (
    proof.currency === (chain ? 'USDT' : 'CNY') &&
    fraction.length <= scale &&
    BigInt(`${whole}${fraction.padEnd(scale, '0')}`) === BigInt(row.units) &&
    normalize(proof.originalPayment) === normalize(row.original) &&
    normalize(proof.reference) === normalize(row.reference)
  );
}

type Route = { payment: string; buyer: string; cents: string };
export async function holdRefund(tx: Db, tenant: string, source: { order: string } | { payment: string }) {
  const [row] =
    await tx.execute<Route>(sql`insert into checkout_refunds(tenant,buyer,payment,provider,receipt_id,cents)
  select p.tenant,p.buyer,p.request_id,p.provider,p.receipt_id,p.cents from checkout_payments p join checkouts c
   on c.tenant=p.tenant and c.buyer=p.buyer and c.request_id=p.checkout_id
  where p.tenant=${tenant} and ${'order' in source ? sql`p.state='applied' and c.order_id=${source.order}` : sql`p.state='unallocated' and p.request_id=${source.payment}`}
  on conflict do nothing returning payment,buyer,cents::text`);
  if (row) {
    await tx.execute(sql`insert into refund_dispatch(tenant,payment,version)
      select tenant,${row.payment},version from (
       select tenant,mode,version from refund_policies where tenant=${tenant} order by version desc limit 1
      ) latest where mode='automatic'`);
    await post(
      tx,
      tenant,
      `route_hold:${row.payment}`,
      `wallet:${row.buyer}`,
      `return_due:${row.buyer}`,
      BigInt(row.cents)
    );
  }
}
async function release(tx: Db, tenant: string, row: Route, to: 'wallet' | 'channel') {
  await tx.execute(
    sql`update checkout_refunds set destination=${to},resolved_at=clock_timestamp() where tenant=${tenant} and payment=${row.payment}`
  );
  await tx.execute(
    sql`update refund_dispatch set next_try='infinity' where tenant=${tenant} and payment=${row.payment}`
  );
  await post(
    tx,
    tenant,
    `route_release:${row.payment}`,
    `return_due:${row.buyer}`,
    `wallet:${row.buyer}`,
    BigInt(row.cents)
  );
}
export function acceptWalletRefund(db: Db, { tenant, buyer }: { tenant: string; buyer: string }, id: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<
      Route & { destination: string | null }
    >(sql`select payment,buyer,cents::text,destination from checkout_refunds
    where tenant=${tenant} and buyer=${buyer} and payment=${id} for update`);
    if (!row || row.destination === 'channel') return false;
    if (!row.destination) await release(tx, tenant, row, 'wallet');
    return true;
  });
}
// 在渠道冻结事务内调用，普通钱包充值仍按实际可用余额退款。
export async function useOriginalFunds(tx: Db, tenant: string, provider: string, id: string) {
  const [source] = await tx.execute(
    sql`select 1 from checkout_payments where tenant=${tenant} and provider=${provider} and receipt_id=${id}`
  );
  if (!source) return true;
  const [row] =
    await tx.execute<Route>(sql`select payment,buyer,cents::text from checkout_refunds where tenant=${tenant}
   and provider=${provider} and receipt_id=${id} and destination is null for update`);
  if (!row) return false;
  await release(tx, tenant, row, 'channel');
  return true;
}
export function refundQueue(
  db: Db,
  { tenant, buyer, role }: { tenant: string; buyer: string; role?: string },
  checkout?: string
) {
  return db.execute(sql`select r.payment,r.provider,r.receipt_id as receipt,r.cents::text,r.created_at as created,
 case when r.destination='wallet' then r.resolved_at else coalesce(s.resolved_at,a.resolved_at,u.resolved_at) end as "resolvedAt",
 r.buyer=${buyer} as own,c.title,case when p.state='applied' then c.order_id end as "orderId",
 case when r.destination='wallet' then 'wallet' when r.destination is null then 'waiting'
 when coalesce(s.state,a.state,u.state) in ('succeeded','paid') then 'returned'
 when coalesce(s.state,a.state,u.state)='failed' then 'failed' else 'processing' end as status
 from checkout_refunds r join checkout_payments p on p.tenant=r.tenant and p.request_id=r.payment
 join checkouts c on c.tenant=p.tenant and c.buyer=p.buyer and c.request_id=p.checkout_id
 left join stripe_returns s on s.tenant=r.tenant and s.topup=r.receipt_id and r.provider='stripe'
 left join channel_returns a on a.tenant=r.tenant and a.topup=r.receipt_id and a.provider=r.provider
 left join usdt_returns u on u.tenant=r.tenant and u.topup=r.receipt_id and r.provider='usdt'
 where r.tenant=${tenant} and ${checkout ? sql`r.buyer=${buyer} and p.checkout_id=${checkout}` : sql`(r.buyer=${buyer} or ${role === 'admin'})`}
 order by (r.destination is null) desc,r.created_at desc limit 100`);
}

export async function refundPolicy(db: Db, tenant: string) {
  const [row] = await db.execute<{ mode: 'automatic' | 'manual'; version: number }>(sql`
   select mode,version from refund_policies where tenant=${tenant} order by version desc limit 1`);
  return row ?? { mode: 'manual' as const, version: 0 };
}

export async function saveRefundPolicy(
  db: Db,
  actor: { tenant: string; buyer: string },
  mode: 'manual' | 'automatic',
  version: number
) {
  const [row] = await db.execute(sql`insert into refund_policies(tenant,actor,mode,version)
   select ${actor.tenant},${actor.buyer},${mode},${version + 1}
   where (select coalesce(max(version),0) from refund_policies where tenant=${actor.tenant})=${version}
   on conflict do nothing returning mode,version`);
  return row;
}

// 只领取尚未进入渠道的退款。渠道认领时原子释放暂存款，外部结果未知由各自查单任务接手。
export function claimAutomaticRefunds(db: Db) {
  return db.execute<{
    tenant: string;
    buyer: string;
    provider: 'alipay' | 'stripe' | 'epay' | 'usdt';
    receipt: string;
  }>(sql`
   with due as (
    select d.payment,p.actor,f.provider,f.receipt_id
    from refund_dispatch d join refund_policies p using(tenant,version)
    join checkout_refunds f using(tenant,payment)
    join accounts a on (a.tenant,a.buyer)=(p.tenant,p.actor)
    where d.next_try<=clock_timestamp() and p.mode='automatic' and a.role='admin'
      and not a.suspended and f.destination is null and f.buyer<>p.actor
    order by d.next_try,d.payment limit 8 for update of d skip locked
   )
   update refund_dispatch d set next_try=clock_timestamp()+interval '5 minutes'
   from due where d.payment=due.payment returning d.tenant,due.actor as buyer,due.provider,due.receipt_id as receipt`);
}
