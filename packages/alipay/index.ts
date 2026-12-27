import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { formatCny, parseCny } from '../money/index.ts';

type Db = PostgresJsDatabase;
type Owner = { tenant: string; buyer: string };
export type Merchant = {
  tenant: string;
  merchant: string;
  active: boolean;
  app: string;
  seller: string;
  origin: string;
  call: (
    method: 'precreate' | 'query' | 'refund' | 'fastpay/refund/query',
    body: Record<string, string>
  ) => Promise<unknown>;
  verify: (params: Record<string, string>) => boolean;
};
type Topup = Owner & {
  merchant: string;
  id: string;
  app_id: string;
  seller_id: string;
  cents: string;
  qr: string | null;
  trade_no: string | null;
  state: string;
};
const columns = sql`id,tenant,buyer,merchant,app_id,seller_id,cents::text,qr,trade_no,state`;
export class InvalidReceipt extends Error {}
export class UnknownPayment extends Error {}
const trade = z.object({
  out_trade_no: z.uuid(),
  trade_status: z.enum(['TRADE_SUCCESS', 'TRADE_FINISHED', 'TRADE_CLOSED', 'WAIT_BUYER_PAY']),
  trade_no: z.string().regex(/^\d{10,64}$/),
  total_amount: z.string().regex(/^[1-9]\d{0,5}(?:\.\d{1,2})?$|^0\.\d{1,2}$/),
  trans_currency: z.literal('CNY').optional(),
  app_id: z.string().optional(),
  seller_id: z.string().optional(),
});
const qr = z.object({
  out_trade_no: z.uuid(),
  qr_code: z
    .url()
    .max(2048)
    .refine((s) => new URL(s).origin === 'https://qr.alipay.com'),
});

function result(row: Topup) {
  return { id: row.id, state: row.state, qr: row.state === 'pending' ? row.qr : null };
}

export async function create(
  db: Db,
  g: Merchant,
  { tenant, buyer }: Owner,
  requestId: string,
  cents: string
) {
  if (g.tenant !== tenant || !g.active) throw new InvalidReceipt();
  const [fresh] =
    await db.execute<Topup>(sql`INSERT INTO alipay_topups(tenant,buyer,merchant,request_id,cents,app_id,seller_id)
   VALUES(${tenant},${buyer},${g.merchant},${requestId},${cents},${g.app},${g.seller})
   ON CONFLICT(tenant,buyer,request_id) DO NOTHING RETURNING ${columns}`);
  if (!fresh) {
    const [prior] = await db.execute<Topup>(sql`SELECT ${columns} FROM alipay_topups
       WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${requestId}`);
    if (
      !prior ||
      prior.merchant !== g.merchant ||
      prior.cents !== cents ||
      prior.app_id !== g.app ||
      prior.seller_id !== g.seller
    )
      throw new InvalidReceipt();
    return result(prior);
  }
  const raw = await g.call('precreate', {
    out_trade_no: fresh.id,
    total_amount: formatCny(BigInt(cents)),
    seller_id: g.seller,
    subject: 'AcctHub 钱包充值',
    timeout_express: '15m',
    notify_url: `${g.origin}/api/webhooks/alipay/${g.merchant}`,
  });
  const parsed = qr.safeParse(raw);
  if (!parsed.success || parsed.data.out_trade_no !== fresh.id) throw new InvalidReceipt();
  const [saved] = await db.execute<Topup>(sql`UPDATE alipay_topups SET qr=${parsed.data.qr_code},
   state=CASE WHEN state='unknown' THEN 'pending' ELSE state END WHERE id=${fresh.id} RETURNING ${columns}`);
  return result(saved);
}

async function confirm(db: Db, g: Merchant, raw: unknown, expected?: string) {
  const parsed = trade.safeParse(raw);
  if (!parsed.success) throw new InvalidReceipt();
  const data = parsed.data;
  if (expected && data.out_trade_no !== expected) throw new InvalidReceipt();
  if (
    (data.app_id !== undefined && data.app_id !== g.app) ||
    (data.seller_id !== undefined && data.seller_id !== g.seller)
  )
    throw new InvalidReceipt();
  return db.transaction(async (tx) => {
    const [row] =
      await tx.execute<Topup>(sql`SELECT ${columns} FROM alipay_topups WHERE id=${data.out_trade_no}
     AND tenant=${g.tenant} AND merchant=${g.merchant} AND app_id=${g.app} AND seller_id=${g.seller} FOR UPDATE`);
    if (
      !row ||
      BigInt(row.cents) !== parseCny(data.total_amount) ||
      (row.trade_no && data.trade_no !== row.trade_no)
    )
      throw new InvalidReceipt();
    if (row.state === 'paid') return result(row);
    if (data.trade_status === 'WAIT_BUYER_PAY') return result(row);
    if (data.trade_status === 'TRADE_CLOSED') {
      await tx.execute(sql`UPDATE alipay_topups SET state='closed' WHERE id=${row.id}`);
      return result({ ...row, state: 'closed' });
    }
    // 查单回包可能没有收款主体，必须先有使用指定应用和卖家预下单成功的凭据。
    if (expected && !row.qr) throw new UnknownPayment();
    await tx.execute(sql`UPDATE alipay_topups SET state='paid',trade_no=${data.trade_no},paid_at=clock_timestamp()
     WHERE id=${row.id}`);
    await post(
      tx,
      row.tenant,
      `alipay:${row.id}`,
      'alipay_clearance',
      `wallet:${row.buyer}`,
      BigInt(row.cents)
    );
    return result({ ...row, state: 'paid' });
  });
}

export async function notify(db: Db, g: Merchant, fields: Record<string, string>) {
  if (
    fields.sign_type !== 'RSA2' ||
    !fields.sign ||
    fields.app_id !== g.app ||
    fields.seller_id !== g.seller ||
    !g.verify(fields)
  )
    throw new InvalidReceipt();
  return confirm(db, g, fields);
}
export async function check(db: Db, all: Merchant[], actor: Owner, id: string) {
  const [row] =
    await db.execute<Topup>(sql`SELECT ${columns} FROM alipay_topups WHERE id=${id} AND tenant=${actor.tenant}
   AND buyer=${actor.buyer} `);
  if (!row) return null;
  const g = all.find(
    (m) =>
      m.tenant === actor.tenant &&
      m.merchant === row.merchant &&
      m.app === row.app_id &&
      m.seller === row.seller_id
  );
  if (!g) return null;
  if (row.state === 'paid' || row.state === 'closed') return result(row);
  const raw = await g.call('query', { out_trade_no: id });
  return confirm(db, g, raw, id);
}
export async function list(db: Db, { tenant, buyer }: Owner) {
  return db.execute(sql`SELECT id,cents::text,state FROM alipay_topups WHERE tenant=${tenant} AND buyer=${buyer}
   ORDER BY created_at DESC,id LIMIT 50`);
}
