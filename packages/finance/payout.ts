import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { FinanceConflict, lockAgent, offset, outstanding } from './reversals.ts';

const code = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const mappings = z
  .array(z.strictObject({ buyer: z.uuid().toLowerCase(), recipient: code }))
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.buyer)).size === rows.length &&
      new Set(rows.map((r) => r.recipient)).size === rows.length
  );
const gateways = z
  .array(
    z.strictObject({
      tenant: z.uuid().toLowerCase(),
      merchant: code,
      token: z.string().regex(/^[!-~]{16,2048}$/),
      url: z.url().refine((v) => {
        const u = new URL(v);
        return (
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          v === u.href.replace(/\/$/, '')
        );
      }),
      beneficiaries: mappings,
    })
  )
  .refine((rows) => new Set(rows.map((r) => r.tenant)).size === rows.length);
function gateway(tenant: string) {
  try {
    return gateways.parse(JSON.parse(process.env.PAYOUT_GATEWAYS || '[]')).find((g) => g.tenant === tenant);
  } catch {
    throw new FinanceConflict();
  }
}

type Order = { id: string; tenant: string; buyer: string; cents: string };
type Transfer = Order & {
  merchant: string;
  endpoint: string;
  recipient: string;
  actor: string;
  state: string;
};
export async function bindPayout(tx: Db, row: Order) {
  const config = gateway(row.tenant);
  if (!config) return;
  const payee = config.beneficiaries.find((b) => b.buyer === row.buyer);
  if (!payee) throw new FinanceConflict();
  await tx.execute(sql`insert into payout_requests(id,tenant,buyer,cents,merchant,endpoint,recipient)
 values(${row.id},${row.tenant},${row.buyer},${row.cents},${config.merchant},${config.url},${payee.recipient})`);
}

export async function markPaid(tx: Db, row: Order, actor: string, reference: string) {
  await tx.execute(sql`update withdrawals set state='paid',payer=${actor},paid_at=clock_timestamp(),reference=${reference}
 where tenant=${row.tenant} and id=${row.id}`);
  await post(tx, row.tenant, `paid:${row.id}`, 'payout_pending', 'cash', BigInt(row.cents));
}
export async function release(tx: Db, row: Order) {
  await post(tx, row.tenant, `reject:${row.id}`, 'payout_pending', `wallet:${row.buyer}`, BigInt(row.cents));
  await offset(tx, row.tenant, row.buyer, `reject:${row.id}`);
}

function credentials(row: Transfer) {
  const config = gateway(row.tenant);
  if (!config || row.endpoint !== config.url || row.merchant !== config.merchant) throw new FinanceConflict();
  return config;
}

const result = z.strictObject({
  tenant: z.uuid(),
  merchant: code,
  id: z.uuid(),
  recipient: code,
  cents: z.string(),
  currency: z.literal('CNY'),
  state: z.enum(['paid', 'failed']),
  reference: code.nullable(),
});

async function inquire(db: Db, row: Transfer, request: typeof fetch) {
  const { token } = credentials(row);
  const response = await request(`${row.endpoint}/payouts/${row.id}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const parsed = result.safeParse(await response.json());
  if (!parsed.success) return;
  const r = parsed.data;
  if (
    r.id !== row.id ||
    r.tenant !== row.tenant ||
    r.merchant !== row.merchant ||
    r.recipient !== row.recipient ||
    r.cents !== row.cents ||
    (r.state === 'paid') !== (r.reference !== null)
  )
    return;
  await db.transaction(async (tx) => {
    const [w] = await tx.execute(
      sql`select state from withdrawals where tenant=${row.tenant} and id=${row.id} for update`
    );
    if (w?.state !== 'approved') return;
    const [resolved] =
      await tx.execute(sql`update payout_requests set state=${r.state},reference=${r.reference},resolved_at=clock_timestamp()
    where id=${row.id} and tenant=${row.tenant} and state='unknown' returning id`);
    if (!resolved) return;
    if (r.reference !== null) await markPaid(tx, row, row.actor, r.reference);
    else {
      await lockAgent(tx, row.tenant, row.buyer);
      await tx.execute(
        sql`update withdrawals set state='rejected',reviewer=${row.actor},reviewed_at=clock_timestamp() where tenant=${row.tenant} and id=${row.id}`
      );
      await release(tx, row);
    }
  });
}

// 先提交不可重发的状态。即使发送前进程退出，也只能通过原单号核实。
export async function sendPayout(
  db: Db,
  actor: { tenant: string; buyer: string },
  id: string,
  cents: string,
  request: typeof fetch = fetch
) {
  const { tenant, buyer } = actor;
  const transfer = await db.transaction(async (tx) => {
    const [w] = await tx.execute(
      sql`select state,buyer from withdrawals where tenant=${tenant} and id=${id} for update`
    );
    const [r] = await tx.execute<Transfer>(
      sql`select id,tenant,buyer,cents::text,endpoint,merchant,recipient,state,actor from payout_requests where tenant=${tenant} and id=${id} for update`
    );
    if (!r || w?.state !== 'approved' || w.buyer === buyer || r.cents !== cents || r.state !== 'approved')
      throw new FinanceConflict();
    const config = credentials(r);
    if (!config.beneficiaries.some((b) => b.buyer === r.buyer && b.recipient === r.recipient))
      throw new FinanceConflict();
    const [operator] = await tx.execute(
      sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} and role='admin' and not suspended for share`
    );
    if (!operator) throw new FinanceConflict();
    const [agent] = await tx.execute(
      sql`select buyer from accounts where tenant=${tenant} and buyer=${r.buyer} and role='agent' and not suspended for share`
    );
    if (!agent) throw new FinanceConflict();
    await lockAgent(tx, tenant, r.buyer);
    await offset(tx, tenant, r.buyer, `payout:${id}`);
    if ((await outstanding(tx, tenant, r.buyer)) !== 0n) throw new FinanceConflict();
    await tx.execute(
      sql`update payout_requests set state='unknown',actor=${buyer},submitted_at=clock_timestamp(),next_check=clock_timestamp()+interval '1 minute' where id=${id}`
    );
    return { ...r, actor: buyer, token: config.token };
  });
  const { merchant, recipient, token, endpoint } = transfer;
  try {
    const response = await request(`${endpoint}/payouts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': id,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ tenant, id, merchant, recipient, cents, currency: 'CNY' }),
    });
    await response.body?.cancel();
  } catch {
    /* 请求结果未知，仍按原号查询。 */
  }
  await inquire(db, transfer, request).catch(() => undefined);
}

export async function reconcilePayouts(db: Db, request: typeof fetch = fetch) {
  const rows =
    await db.execute<Transfer>(sql`update payout_requests set next_check=clock_timestamp()+interval '2 minutes' where id in(
 select id from payout_requests where state='unknown' and next_check<=clock_timestamp() order by next_check,id limit 8 for update skip locked
 ) returning id,tenant,buyer,cents::text,endpoint,merchant,recipient,state,actor`);
  const checks = await Promise.allSettled(rows.map((r) => inquire(db, r, request)));
  if (checks.some((r) => r.status === 'rejected')) throw new Error('部分提现查单未完成');
}
