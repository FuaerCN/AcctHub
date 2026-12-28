import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type Gateway, verifyAccount } from '../payments/index.ts';
import type { Source } from './channels.ts';

export type Sources = { providers: Gateway[]; channels: Source[] };
export type Outcome = { state: 'failed' | 'succeeded'; receipt: string | null };
type Payment = {
  id: string;
  buyer: string;
  tenant: string;
  channel: string;
  provider: string;
  topup: string;
  merchant: string;
  trade: string;
  platform: string;
  payee: string;
  live: boolean;
};
type Handle = { send: () => Promise<unknown>; query: () => Promise<Outcome | null> };

function stripeHandle(g: Gateway, p: Payment, id: string, cents: string): Handle {
  const metadata = { tenant: p.tenant, merchant: p.merchant, buyer: p.buyer, topup: p.topup, partial: id };
  return {
    async send() {
      await verifyAccount(g);
      return g.stripe.refunds.create(
        { payment_intent: p.trade, amount: Number(cents), metadata },
        { idempotencyKey: `accthub-partial-${id}`, maxNetworkRetries: 0 }
      );
    },
    async query() {
      await verifyAccount(g);
      const page = await g.stripe.refunds.list({ payment_intent: p.trade, limit: 100 });
      const found = page.data.filter((r) => r.metadata?.partial === id);
      if (found.length !== 1) return null;
      const r = found[0];
      if (
        !r.id.startsWith('re_') ||
        r.object !== 'refund' ||
        r.currency !== 'cny' ||
        String(r.amount) !== cents ||
        r.payment_intent !== p.trade ||
        Object.entries(metadata).some(([k, v]) => r.metadata?.[k] !== v)
      )
        return null;
      if (r.status === 'succeeded') return { receipt: r.id, state: 'succeeded' };
      if (r.status === 'failed' || r.status === 'canceled') return { receipt: r.id, state: 'failed' };
      return null;
    },
  };
}

// 只沿原订单、支付尝试、已收款流水与入账凭证定位渠道。停用的原商户仍可处理旧单。
export async function partialSource(
  db: Db,
  sources: Sources,
  tenant: string,
  order: string,
  payment: string,
  id: string,
  cents: string
): Promise<Handle | null> {
  const [p] = await db.execute<Payment>(sql`
 SELECT x.request_id as id,x.buyer,x.tenant,x.cents::text as channel,x.provider,x.receipt_id as topup,
 coalesce(s.merchant,a.merchant,e.merchant) as merchant,coalesce(s.payment_id,a.trade_no,e.trade_no) as trade,
 coalesce(a.app_id,e.origin) as platform,coalesce(a.seller_id,e.pid) as payee,s.live
 FROM checkout_payments x JOIN checkouts h ON (h.tenant,h.buyer,h.request_id)=(x.tenant,x.buyer,x.checkout_id)
 JOIN ledger_entries l ON l.tenant=x.tenant::text AND l.event=(case when x.provider='stripe' then 'topup' else x.provider end)||':'||x.receipt_id
   AND l.debit=x.provider||'_clearance' AND l.credit='wallet:'||x.buyer AND l.cents=x.cents
 LEFT JOIN topups s ON x.provider='stripe' AND s.state='paid' AND (s.tenant,s.buyer,s.id,s.request_id,s.cents)=(x.tenant,x.buyer,x.receipt_id,x.request_id,x.cents)
 LEFT JOIN alipay_topups a ON x.provider='alipay' AND a.state='paid' AND (a.tenant,a.buyer,a.id,a.request_id,a.cents)=(x.tenant,x.buyer,x.receipt_id,x.request_id,x.cents)
 LEFT JOIN epay_topups e ON x.provider='epay' AND e.state='paid' AND (e.tenant,e.buyer,e.id,e.request_id,e.cents)=(x.tenant,x.buyer,x.receipt_id,x.request_id,x.cents)
 WHERE x.tenant=${tenant} AND h.order_id=${order} AND x.state='applied' AND x.request_id=${payment}
 AND NOT EXISTS(SELECT FROM checkout_refunds WHERE tenant=x.tenant AND payment=x.request_id)`);
  if (!p?.trade || !p.merchant) return null;
  if (p.provider === 'stripe') {
    const g = sources.providers.find(
      (g) => g.tenant === tenant && g.live === p.live && g.merchant === p.merchant
    );
    return g ? stripeHandle(g, p, id, cents) : null;
  }
  const g = sources.channels.find(
    (g) =>
      g.tenant === tenant &&
      g.provider === p.provider &&
      g.merchant === p.merchant &&
      g.platform === p.platform &&
      g.payee === p.payee &&
      g.partialRefunds
  );
  if (!g) return null;
  const row = {
    tenant,
    buyer: p.buyer,
    provider: g.provider,
    merchant: p.merchant,
    trade_no: p.trade,
    topup: p.topup,
    originalCents: p.channel,
    cents,
    request_no: id,
    state: 'unknown',
  };
  return { send: () => g.send(row), query: () => g.query(row) };
}
