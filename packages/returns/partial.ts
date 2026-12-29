import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { lockAgent, offset, reverse } from '../finance/reversals.ts';
import { post } from '../ledger/index.ts';
import { ReturnConflict } from './index.ts';
import { type Outcome, partialSource, type Sources } from './partial-sources.ts';

type Actor = { tenant: string; buyer: string; role?: string; duty?: string | null };
type Command = { requestId: string; reason: string; cents: string; expectedRefunded: string };
type Part = {
  tenant: string;
  order_id: string;
  id: string;
  actor: string;
  request_id: string;
  cents: string;
  channel: string;
  payment: string | null;
  state: string;
  reason: string;
  created: string;
};
type Sale = {
  buyer: string;
  payment: string | null;
  channel: string;
  provider: string | null;
  total: string;
  blocked: boolean;
  reversed: boolean;
};

async function read(tx: Db, a: Actor, order: string, lock = false) {
  const [p] = await tx.execute<Sale>(sql`
 select p.buyer,(p.price-p.promo_cents)::text as total,x.request_id as payment,x.provider,coalesce(x.cents,0)::text as channel,
 exists(select from order_reversals where tenant=p.tenant and order_id=p.id) as reversed,
 (p.from_collection or p.state<>'claimed' or exists(select from support_credits where tenant=p.tenant and order_id=p.id)
 or exists(select from asset_renewals n join purchases u on u.tenant=n.tenant and u.id=n.order_id
    where n.tenant=p.tenant and n.source=p.id and u.state<>'refunded'
    and not exists(select from order_reversals where tenant=u.tenant and order_id=u.id))) as blocked
 from purchases p left join checkout_payments x on x.tenant=p.tenant and x.buyer=p.buyer and x.checkout_id=p.request_id and x.state='applied'
 where p.tenant=${a.tenant} and p.id=${order} and (p.buyer=${a.buyer} or ${a.role === 'admin' && !a.duty}) ${lock ? sql`for update of p` : sql``}`);
  if (!p) throw new ReturnConflict();
  const rows =
    await tx.execute<Part>(sql`select tenant,order_id,id,actor,request_id,payment,state,reason,cents::text,channel::text,created_at as created from partial_refunds
 where tenant=${a.tenant} and order_id=${order} order by created_at desc,id desc`);
  let paid = 0n,
    routed = 0n,
    held = 0n;
  for (const r of rows) {
    if (r.state === 'succeeded') {
      paid += BigInt(r.cents);
      routed += BigInt(r.channel);
    }
    if (r.state === 'pending') held += BigInt(r.cents);
  }
  const total = BigInt(p.total),
    channel = BigInt(p.channel);
  const available = p.reversed ? 0n : total - paid - held;
  const permitted =
    a.role === 'admin' &&
    !a.duty &&
    p.buyer !== a.buyer &&
    !p.blocked &&
    available > 0n &&
    !held &&
    channel <= total;
  return { p, rows, total, channel, available, paid, routed, held, permitted };
}

export async function partialHistory(db: Db, a: Actor, order: string, sources: Sources) {
  return db.transaction(async (tx) => {
    const { p, rows, total, channel, available, paid, held, permitted } = await read(tx, a, order);
    const canRefund =
      permitted && (!p.payment || !!(await partialSource(tx, sources, a.tenant, order, p.payment, '', '0')));
    return {
      total: p.total,
      channel: p.channel,
      wallet: String(total - channel),
      provider: p.provider,
      refunded: p.reversed ? p.total : String(paid),
      held: String(held),
      available: String(available),
      canRefund,
      history: rows.map((r) => ({
        requestId: r.request_id,
        cents: r.cents,
        channel: r.channel,
        wallet: String(BigInt(r.cents) - BigInt(r.channel)),
        state: r.state,
        reason: r.reason,
        created: r.created,
      })),
    };
  });
}

async function settle(db: Db, r: Part, outcome: Outcome) {
  const { tenant, id, order_id: order } = r;
  return db.transaction(async (tx) => {
    const { p, paid, total } = await read(tx, { tenant, buyer: r.actor, role: 'admin' }, order, true);
    const [changed] =
      await tx.execute(sql`update partial_refunds set state=${outcome.state},receipt=${outcome.receipt},resolved_at=clock_timestamp()
 where tenant=${tenant} and id=${id} and state='pending' returning id`);
    if (!changed) return;
    const cents = BigInt(r.cents),
      channel = BigInt(r.channel);
    await post(tx, tenant, `partial_release:${id}`, 'partial_pending', 'partial_reserve', cents);
    if (outcome.state === 'failed') return;
    if (paid + cents === total) await reverse(tx, { tenant, buyer: r.actor }, order, r.reason, true);
    const adjustments = await tx.execute<{
      beneficiary: string;
      promo: boolean;
      event: string;
      debit: string;
      credit: string;
      cents: string;
    }>(
      sql`select beneficiary,promo,event,debit,credit,cents::text from incentive_returns where tenant=${tenant} and id=${id} order by beneficiary`
    );
    for (const a of adjustments) {
      if (!a.promo) await lockAgent(tx, tenant, a.beneficiary);
      await post(tx, tenant, a.event, a.debit, a.credit, BigInt(a.cents));
      if (!a.promo) await offset(tx, tenant, a.beneficiary, a.event);
    }
    if (cents > channel)
      await post(tx, tenant, `partial_wallet:${id}`, 'sales', `wallet:${p.buyer}`, cents - channel);
    if (channel) {
      if (!p.provider || p.payment !== r.payment) throw new ReturnConflict();
      const pending = `${p.provider}_refund_pending`;
      await post(tx, tenant, `partial_channel:${id}`, 'sales', pending, channel);
      await post(tx, tenant, `partial_paid:${id}`, pending, `${p.provider}_clearance`, channel);
    }
  });
}

async function verify(db: Db, r: Part, sources: Sources, send = false) {
  if (r.state !== 'pending') return;
  if (!BigInt(r.channel)) return settle(db, r, { state: 'succeeded', receipt: null });
  if (!r.payment) throw new ReturnConflict();
  const handle = await partialSource(db, sources, r.tenant, r.order_id, r.payment, r.id, r.channel);
  if (!handle) return;
  if (send) await handle.send().catch(() => null);
  const result = await handle.query().catch(() => null);
  if (result) await settle(db, r, result);
}

export async function startPartial(db: Db, a: Actor, order: string, input: Command, sources: Sources) {
  if (a.role !== 'admin' || a.duty || BigInt(input.cents) <= 0n) throw new ReturnConflict();
  const { row, fresh } = await db.transaction(async (tx) => {
    // 锁后重新读取对应订单的退款及补偿记录，避免等待行锁期间沿用旧快照。
    const [locked] = await tx.execute(
      sql`select id from purchases where tenant=${a.tenant} and id=${order} for update`
    );
    if (!locked) throw new ReturnConflict();
    const { p, rows, available, paid, routed, total, channel, permitted } = await read(tx, a, order);
    const prior = rows.find((r) => r.request_id === input.requestId);
    if (prior) {
      if (prior.actor !== a.buyer || prior.reason !== input.reason || prior.cents !== input.cents)
        throw new ReturnConflict();
      return { row: prior, fresh: false };
    }
    const amount = BigInt(input.cents);
    if (!permitted || amount > available || input.expectedRefunded !== String(paid))
      throw new ReturnConflict();
    const share = ((paid + amount) * channel) / total - routed;
    const [row] =
      await tx.execute<Part>(sql`insert into partial_refunds(tenant,order_id,actor,request_id,cents,channel,payment,reason)
 values(${a.tenant},${order},${a.buyer},${input.requestId},${input.cents},${String(share)},${p.payment},${input.reason})
 on conflict do nothing returning *`);
    if (
      !row ||
      (row.payment && !(await partialSource(tx, sources, a.tenant, order, row.payment, row.id, row.channel)))
    )
      throw new ReturnConflict();
    await post(tx, a.tenant, `partial_hold:${row.id}`, 'partial_reserve', 'partial_pending', amount);
    if (!share) await settle(tx, row, { state: 'succeeded', receipt: null });
    return { row, fresh: true };
  });
  if (BigInt(row.channel)) await verify(db, row, sources, fresh);
  return partialHistory(db, a, order, sources);
}

export async function checkPartial(db: Db, a: Actor, requestId: string, sources: Sources) {
  if (a.role !== 'admin' || a.duty) throw new ReturnConflict();
  const [row] = await db.execute<Part>(
    sql`select * from partial_refunds where tenant=${a.tenant} and request_id=${requestId}`
  );
  if (!row) throw new ReturnConflict();
  await verify(db, row, sources);
  return partialHistory(db, a, row.order_id, sources);
}

export async function recoverPartialRefunds(
  db: Db,
  providers: Sources['providers'],
  channels: Sources['channels']
) {
  const rows = await db.execute<Part>(sql`with due as (
 select id from partial_refunds where state='pending' and next_check<=clock_timestamp() order by next_check,id limit 8 for update skip locked)
 update partial_refunds r set attempts=attempts+1,next_check=clock_timestamp()+interval '2 minutes'*least(15,attempts+1)
 from due where r.id=due.id returning r.*`);
  for (const row of rows) await verify(db, row, { providers, channels });
  return rows.length;
}
