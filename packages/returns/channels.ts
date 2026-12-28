import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { merchants } from '../alipay/gateway.ts';
import type { Merchant } from '../alipay/index.ts';
import { type Gateway, gateways, signed, verifySigned } from '../epay/index.ts';
import { useOriginalFunds } from '../finance/refund-routing.ts';
import { post } from '../ledger/index.ts';
import { formatCny, parseCny } from '../money/index.ts';
import { ReturnConflict } from './index.ts';

type Provider = 'alipay' | 'epay';
type Actor = { tenant: string; buyer: string };
export type Row = Actor & {
  originalCents?: string;
  provider: Provider;
  merchant: string;
  topup: string;
  trade_no: string;
  cents: string;
  request_no: string;
  state: string;
};
export type Source = {
  partialRefunds?: boolean;
  tenant: string;
  provider: Provider;
  merchant: string;
  platform: string;
  payee: string;
  send: (row: Row) => Promise<unknown>;
  query: (row: Row) => Promise<{ receipt: string; state: 'failed' | 'succeeded' } | null>;
};

export function alipaySource(g: Merchant): Source {
  const params = (row: Row) => ({
    out_trade_no: row.topup,
    trade_no: row.trade_no,
    out_request_no: row.request_no,
  });
  return {
    tenant: g.tenant,
    provider: 'alipay',
    partialRefunds: true,
    merchant: g.merchant,
    platform: g.app,
    payee: g.seller,
    send: (row) => g.call('refund', { ...params(row), refund_amount: formatCny(BigInt(row.cents)) }),
    async query(row) {
      const value = await g.call('fastpay/refund/query', params(row));
      const data = z
        .object({
          out_trade_no: z.literal(row.topup),
          trade_no: z.literal(row.trade_no),
          out_request_no: z.literal(row.request_no),
          app_id: z.literal(g.app).optional(),
          seller_id: z.literal(g.seller).optional(),
          refund_status: z.literal('REFUND_SUCCESS'),
          refund_amount: z.string(),
          total_amount: z.string().optional(),
          refund_currency: z.literal('CNY').optional(),
          trans_currency: z.literal('CNY').optional(),
          currency: z.literal('CNY').optional(),
        })
        .parse(value);
      if (
        parseCny(data.refund_amount) !== BigInt(row.cents) ||
        (data.total_amount !== undefined &&
          parseCny(data.total_amount) !== BigInt(row.originalCents ?? row.cents))
      )
        return null;
      return { receipt: row.request_no, state: 'succeeded' };
    },
  };
}
export function epaySource(g: Gateway): Source {
  async function call(method: 'refund' | 'refundquery', fields: Record<string, string>) {
    const response = await fetch(`${g.origin}/api/pay/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      body: new URLSearchParams(signed(g, fields)),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ReturnConflict();
    }
    if (method === 'refund') {
      await response.body?.cancel();
      return null;
    }
    const raw = z
      .record(z.string(), z.union([z.string(), z.number().int().safe(), z.null()]))
      .parse(await response.json());
    const params = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value ?? '')]));
    verifySigned(g, params);
    return params;
  }
  return {
    tenant: g.tenant,
    provider: 'epay',
    partialRefunds: g.partialRefunds === true,
    merchant: g.merchant,
    platform: g.origin,
    payee: g.pid,
    send: (row) =>
      call('refund', {
        trade_no: row.trade_no,
        out_refund_no: row.request_no,
        money: formatCny(BigInt(row.cents)),
      }),
    async query(row) {
      const result = await call('refundquery', { out_refund_no: row.request_no });
      const data = z
        .object({
          code: z.literal('0'),
          pid: z.literal(g.pid).optional(),
          currency: z.literal('CNY').optional(),
          refund_no: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
          out_refund_no: z.literal(row.request_no),
          out_trade_no: z.literal(row.topup),
          trade_no: z.literal(row.trade_no),
          status: z.enum(['0', '1']),
          money: z.string(),
        })
        .parse(result);
      if (parseCny(data.money) !== BigInt(row.cents)) return null;
      return { receipt: data.refund_no, state: data.status === '1' ? 'succeeded' : 'failed' };
    },
  };
}
export function channelGateways() {
  return [...merchants().map(alipaySource), ...gateways().map(epaySource)];
}
function scope(g: Source) {
  return g.provider === 'alipay'
    ? sql`FROM alipay_topups t WHERE t.app_id=${g.platform} AND t.seller_id=${g.payee}`
    : sql`FROM epay_topups t WHERE t.origin=${g.platform} AND t.pid=${g.payee}`;
}
function paid(g: Source) {
  return sql`SELECT t.* ${scope(g)} AND t.tenant=${g.tenant} AND t.merchant=${g.merchant} AND t.state='paid'`;
}
export async function channelList(db: Db, all: Source[], id: string | null) {
  if (!all.length) return [];
  const records = sql.join(
    all.map(
      (g) =>
        sql`SELECT t.id,t.tenant,t.buyer,t.paid_at,t.cents,${g.provider}::text AS provider FROM (${paid(g)}) t`
    ),
    sql` UNION ALL `
  );
  return db.execute(sql`SELECT p.id,p.cents::text,a.email,p.paid_at AS at,coalesce(r.state,'available') AS state,r.reason,r.refund_id AS receipt
 FROM (${records}) p JOIN accounts a ON a.tenant=p.tenant AND a.buyer=p.buyer
 LEFT JOIN channel_returns r ON r.tenant=p.tenant AND r.provider=p.provider AND r.topup=p.id
 WHERE (${id}::uuid IS NULL OR p.id=${id})
 ORDER BY (r.state='unknown') DESC NULLS LAST,p.paid_at DESC,p.id LIMIT 50`);
}

async function verify(db: Db, g: Source, row: Row) {
  if (row.state !== 'unknown') return row.state;
  // 创建响应只说明申请发出。凭原申请号复核，查无记录、验签或金额不符一律冻结待核。
  const result = await g.query(row).catch(() => null);
  if (!result) return 'unknown';
  return db.transaction(async (tx) => {
    const [changed] =
      await tx.execute(sql`UPDATE channel_returns SET refund_id=${result.receipt},state=${result.state},resolved_at=clock_timestamp()
 WHERE tenant=${row.tenant} AND provider=${g.provider} AND merchant=${g.merchant} AND topup=${row.topup} AND state='unknown' RETURNING topup`);
    if (!changed) {
      const [current] = await tx.execute<{ state: string }>(
        sql`SELECT state FROM channel_returns WHERE tenant=${row.tenant} AND provider=${g.provider} AND topup=${row.topup}`
      );
      return current.state;
    }
    const ok = result.state === 'succeeded';
    await post(
      tx,
      row.tenant,
      `${g.provider}_${ok ? 'paid' : 'release'}:${row.topup}`,
      `${g.provider}_refund_pending`,
      ok ? `${g.provider}_clearance` : `wallet:${row.buyer}`,
      BigInt(row.cents)
    );
    return result.state;
  });
}
export async function checkChannel(db: Db, g: Source, id: string) {
  const [row] =
    await db.execute<Row>(sql`SELECT r.* FROM channel_returns r JOIN (${paid(g)}) t ON t.id=r.topup AND t.tenant=r.tenant AND t.merchant=r.merchant
 WHERE r.provider=${g.provider} AND r.topup=${id}`);
  if (!row) throw new ReturnConflict();
  return verify(db, g, row);
}
export async function channelReturn(db: Db, all: Source[], actor: Actor, id: string, reason?: string) {
  const g = all.find((item) => item.tenant === actor.tenant);
  if (!g) throw new ReturnConflict();
  const [origin] = await db.execute<{ merchant: string }>(
    sql`SELECT merchant ${g.provider === 'alipay' ? sql`FROM alipay_topups` : sql`FROM epay_topups`} WHERE tenant=${actor.tenant} AND id=${id}`
  );
  const source = all.find(
    (item) =>
      item.tenant === actor.tenant && item.provider === g.provider && item.merchant === origin?.merchant
  );
  if (!source) throw new ReturnConflict();
  if (reason === undefined) return checkChannel(db, source, id);
  const row = await db.transaction(async (tx) => {
    const [payment] = await tx.execute<{ buyer: string; cents: string; trade_no: string }>(
      sql`${paid(source)} AND t.id=${id} FOR UPDATE`
    );
    if (!payment || payment.buyer === actor.buyer) throw new ReturnConflict();
    const wallet = `wallet:${payment.buyer}`;
    const [entry] =
      await tx.execute(sql`SELECT 1 FROM ledger_entries WHERE tenant=${actor.tenant} AND event=${`${source.provider}:${id}`}
 AND debit=${`${source.provider}_clearance`} AND credit=${wallet} AND cents=${payment.cents}`);
    if (!entry) throw new ReturnConflict();
    const [created] =
      await tx.execute<Row>(sql`INSERT INTO channel_returns(provider,tenant,merchant,buyer,actor,topup,trade_no,cents,reason)
 VALUES(${source.provider},${actor.tenant},${source.merchant},${payment.buyer},${actor.buyer},${id},${payment.trade_no},${payment.cents},${reason})
 ON CONFLICT(provider,topup) DO NOTHING RETURNING *`);
    if (created && !(await useOriginalFunds(tx, actor.tenant, source.provider, id)))
      throw new ReturnConflict();
    if (created)
      await post(
        tx,
        actor.tenant,
        `${source.provider}_hold:${id}`,
        wallet,
        `${source.provider}_refund_pending`,
        BigInt(payment.cents)
      );
    return created;
  });
  if (!row) return checkChannel(db, source, id);
  // 仅成功占用全额余额的调用可发单一次。后续所有路径只查单。
  await source.send(row).catch(() => null);
  return 'unknown';
}
export async function recoverChannelReturns(db: Db, all: Source[]) {
  for (const g of all) {
    const rows = await db.execute<{ topup: string }>(sql`WITH due AS (
 SELECT topup FROM channel_returns WHERE tenant=${g.tenant} AND provider=${g.provider} AND merchant=${g.merchant}
 AND resolved_at IS NULL AND next_check<=clock_timestamp() ORDER BY next_check,topup LIMIT 8 FOR UPDATE SKIP LOCKED)
 UPDATE channel_returns r SET attempts=attempts+1,next_check=clock_timestamp()+interval '2 minutes'*least(15,attempts+1)
 FROM due WHERE r.topup=due.topup AND r.provider=${g.provider} RETURNING r.topup`);
    await Promise.all(rows.map((row) => checkChannel(db, g, row.topup)));
  }
}
