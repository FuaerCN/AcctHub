import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { post } from '../ledger/index.ts';

type Route = { payment: string; buyer: string; cents: string };
export async function holdRefund(tx: Db, tenant: string, source: { order: string } | { payment: string }) {
  const [row] =
    await tx.execute<Route>(sql`insert into checkout_refunds(tenant,buyer,payment,provider,receipt_id,cents)
  select p.tenant,p.buyer,p.request_id,p.provider,p.receipt_id,p.cents from checkout_payments p join checkouts c
   on c.tenant=p.tenant and c.buyer=p.buyer and c.request_id=p.checkout_id
  where p.tenant=${tenant} and ${'order' in source ? sql`p.state='applied' and c.order_id=${source.order}` : sql`p.state='unallocated' and p.request_id=${source.payment}`}
  on conflict do nothing returning payment,buyer,cents::text`);
  if (row)
    await post(
      tx,
      tenant,
      `route_hold:${row.payment}`,
      `wallet:${row.buyer}`,
      `return_due:${row.buyer}`,
      BigInt(row.cents)
    );
}
async function release(tx: Db, tenant: string, row: Route, to: 'wallet' | 'channel') {
  await tx.execute(
    sql`update checkout_refunds set destination=${to},resolved_at=clock_timestamp() where tenant=${tenant} and payment=${row.payment}`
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
