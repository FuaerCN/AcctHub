import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { formatCny, parseCny } from '../money/index.ts';

type Db = PostgresJsDatabase;
type Owner = { tenant: string; buyer: string };
type Params = Record<string, string>;
type Row = Owner & {
  id: string;
  origin: string;
  pid: string;
  channel: string;
  cents: string;
  state: string;
  trade_no: string | null;
};
export type Gateway = {
  origin: string;
  store: string;
  pid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
};
export class InvalidReceipt extends Error {}
export class UnknownPayment extends Error {}
export const request = z.strictObject({
  requestId: z.uuid().toLowerCase(),
  channel: z.enum(['alipay', 'wxpay']),
  cents: z.string().regex(/^[1-9]\d{0,7}$/),
});
const receipt = z.object({
  out_trade_no: z.uuid(),
  pid: z.string().regex(/^\d+$/),
  trade_no: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  type: z.string(),
  money: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/),
  currency: z.literal('CNY').optional(),
  param: z.literal('CNY'),
  refundmoney: z.enum(['', '0', '0.00']).optional(),
});
function https(value?: string): value is string {
  return !!value && URL.canParse(value) && value.startsWith('https://') && new URL(value).origin === value;
}
export function gateway(env: NodeJS.ProcessEnv = process.env): Gateway | undefined {
  const {
    EPAY_ORIGIN: origin,
    EPAY_PID: pid,
    EPAY_PRIVATE_KEY: key,
    EPAY_PUBLIC_KEY: pub,
    STORE_ORIGIN: store,
  } = env;
  if (!https(origin) || !https(store) || !pid || !/^\d{1,18}$/.test(pid) || !key || !pub) return;
  const privateKey = createPrivateKey(key.replaceAll('\\n', '\n'));
  const publicKey = createPublicKey(pub.replaceAll('\\n', '\n'));
  if (
    [privateKey, publicKey].some(
      (k) => k.asymmetricKeyType !== 'rsa' || (k.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    )
  )
    throw new Error('易支付需要有效的商户私钥和平台公钥');
  return { origin, pid, store, privateKey, publicKey };
}
function canonical(params: Params) {
  return Buffer.from(
    Object.keys(params)
      .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '')
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join('&')
  );
}
function signed(g: Gateway, fields: Params) {
  const params = {
    ...fields,
    pid: g.pid,
    sign_type: 'RSA',
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  return { ...params, sign: sign('RSA-SHA256', canonical(params), g.privateKey).toString('base64') };
}

const columns = sql`id,tenant,buyer,cents::text,pid,origin,channel,state,trade_no`;
export async function create(db: Db, g: Gateway, { tenant, buyer }: Owner, input: z.infer<typeof request>) {
  const { requestId, cents, channel } = input;
  await db.execute(sql`INSERT INTO epay_topups(tenant,buyer,request_id,cents,origin,pid,channel)
 VALUES(${tenant},${buyer},${requestId},${cents},${g.origin},${g.pid},${channel})
 ON CONFLICT(tenant,buyer,request_id) DO NOTHING`);
  const [row] = await db.execute<Row>(
    sql`SELECT ${columns} FROM epay_topups WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${requestId}`
  );
  if (
    !row ||
    row.origin !== g.origin ||
    row.pid !== g.pid ||
    row.channel !== channel ||
    row.cents !== cents ||
    row.state !== 'pending'
  )
    throw new InvalidReceipt();
  const fields = signed(g, {
    type: channel,
    out_trade_no: row.id,
    name: 'AcctHub 钱包充值',
    money: formatCny(BigInt(cents)),
    notify_url: `${g.store}/api/webhooks/epay`,
    return_url: `${g.store}/api/webhooks/epay/return`,
    param: 'CNY',
  });
  return { action: `${g.origin}/api/pay/submit`, fields };
}

export async function confirm(db: Db, g: Gateway, params: Params, expectedId?: string) {
  if (
    !params.sign ||
    params.sign_type !== 'RSA' ||
    !/^\d{10}$/.test(params.timestamp) ||
    Math.abs(Number(params.timestamp) - Date.now() / 1000) > 300 ||
    !verify('RSA-SHA256', canonical(params), g.publicKey, Buffer.from(params.sign, 'base64'))
  )
    throw new InvalidReceipt();
  const parsed = receipt.safeParse(params);
  if (!parsed.success || parsed.data.pid !== g.pid) throw new InvalidReceipt();
  const { out_trade_no: id, trade_no: tradeNo, money, type } = parsed.data;
  if (expectedId) {
    if (id !== expectedId || params.code !== '0' || !['0', '1'].includes(params.status))
      throw new InvalidReceipt();
  } else if (params.trade_status !== 'TRADE_SUCCESS') throw new InvalidReceipt();
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<Row>(sql`SELECT ${columns} FROM epay_topups WHERE id=${id}
     AND origin=${g.origin} AND pid=${g.pid} FOR UPDATE`);
    if (
      !row ||
      row.channel !== type ||
      BigInt(row.cents) !== parseCny(money) ||
      (row.trade_no && row.trade_no !== tradeNo)
    )
      throw new InvalidReceipt();
    if (row.state === 'paid' || (expectedId && params.status === '0')) return { state: row.state };
    await tx.execute(
      sql`UPDATE epay_topups SET state='paid',trade_no=${tradeNo},paid_at=clock_timestamp() WHERE id=${id}`
    );
    await post(tx, row.tenant, `epay:${id}`, 'epay_clearance', `wallet:${row.buyer}`, BigInt(row.cents));
    return { state: 'paid' };
  });
}
export async function check(db: Db, g: Gateway, actor: Owner, id: string) {
  const [row] =
    await db.execute<Row>(sql`SELECT ${columns} FROM epay_topups WHERE id=${id} AND tenant=${actor.tenant} AND buyer=${actor.buyer}
    AND origin=${g.origin} AND pid=${g.pid}`);
  if (!row) return null;
  if (row.state === 'paid') return { state: row.state };
  let data: unknown;
  try {
    const res = await fetch(`${g.origin}/api/pay/query`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      body: new URLSearchParams(signed(g, { out_trade_no: id })),
    });
    if (!res.ok) throw new UnknownPayment();
    data = await res.json();
  } catch {
    throw new UnknownPayment();
  }
  const result = z
    .record(z.string(), z.union([z.string(), z.number().int().safe(), z.null()]))
    .safeParse(data);
  if (!result.success) throw new InvalidReceipt();
  return confirm(
    db,
    g,
    Object.fromEntries(Object.entries(result.data).map(([key, val]) => [key, String(val ?? '')])),
    id
  );
}
export async function list(db: Db, { tenant, buyer }: Owner) {
  return db.execute(
    sql`SELECT id,cents::text,channel,state FROM epay_topups WHERE tenant=${tenant} AND buyer=${buyer} ORDER BY created_at DESC,id LIMIT 50`
  );
}
