import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import Stripe from 'stripe';
import { z } from 'zod';
import { post } from '../ledger/index.ts';

type Db = PostgresJsDatabase;
type Owner = { tenant: string; buyer: string };
export type Gateway = {
  tenant: string;
  merchant: string;
  stripe: Stripe;
  live: boolean;
  origin: string;
  secret: string;
};
const config = z.strictObject({
  tenant: z.uuid().transform((v) => v.toLowerCase()),
  merchant: z.string().regex(/^acct_[A-Za-z0-9]+$/),
  secretKey: z.string().regex(/^sk_(live|test)_[A-Za-z0-9]+$/),
  webhookSecret: z.string().regex(/^whsec_[A-Za-z0-9]+$/),
  origin: z.string(),
});
export function gateways(raw = process.env.STRIPE_MERCHANTS): Gateway[] {
  if (!raw?.trim()) return [];
  try {
    const entries = z.array(config).parse(JSON.parse(raw));
    for (const field of ['tenant', 'merchant', 'secretKey', 'webhookSecret'] as const)
      if (new Set(entries.map((item) => item[field])).size !== entries.length) throw new Error();
    return entries.map(({ tenant, merchant, origin, secretKey: key, webhookSecret: secret }) => {
      const parsed = new URL(origin);
      const live = key.startsWith('sk_live_');
      if (
        parsed.origin !== origin ||
        !(
          parsed.protocol === 'https:' ||
          (!live && parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))
        )
      )
        throw new Error();
      return {
        tenant,
        merchant,
        stripe: new Stripe(key, { timeout: 9000, maxNetworkRetries: 0 }),
        secret,
        live,
        origin,
      };
    });
  } catch {
    throw new Error('STRIPE_MERCHANTS 配置无效或存在重复绑定');
  }
}
// 每个独立密钥首次使用前核对实际收款账户，网络异常允许稍后重新核对。
const verified = new WeakMap<Stripe, string>();
export async function verifyAccount(g: Gateway) {
  if (verified.get(g.stripe) === g.merchant) return;
  const account = await g.stripe.accounts.retrieve(null).catch(() => {
    throw new PaymentUnknown();
  });
  if (account.id !== g.merchant) throw new PaymentConflict();
  verified.set(g.stripe, account.id);
}
export class PaymentConflict extends Error {}
export class PaymentUnknown extends Error {}
type Row = Owner & {
  id: string;
  cents: string;
  state: string;
  live: boolean;
  session_id: string | null;
  payment_id: string | null;
  recent: boolean;
};
const columns = sql`id,tenant,buyer,cents::text,state,live,session_id,payment_id,created_at>now()-interval '1 hour' AS recent`;
const shape = z.object({
  id: z.string().startsWith('cs_'),
  object: z.literal('checkout.session'),
  mode: z.literal('payment'),
  client_reference_id: z.uuid(),
  livemode: z.boolean(),
  currency: z.literal('cny'),
  amount_total: z.number().int().positive(),
  metadata: z.object({ merchant: z.string(), tenant: z.uuid(), buyer: z.uuid(), topup: z.uuid() }),
  status: z.enum(['complete', 'open', 'expired']),
  payment_status: z.enum(['paid', 'unpaid']),
  payment_intent: z.string().startsWith('pi_').nullable(),
  url: z.string().nullable().optional(),
});
export function parseSession(value: unknown) {
  const parsed = shape.safeParse(value);
  if (!parsed.success) throw new PaymentConflict();
  return parsed.data;
}
type Session = z.infer<typeof shape>;

/** 所有确认路径共享同一事务，支付单号及渠道支付凭据均唯一。 */
export async function confirm(db: Db, g: Gateway, s: Session, expectedId: string) {
  const { tenant, buyer, topup } = s.metadata;
  if (
    tenant !== g.tenant ||
    s.metadata.merchant !== g.merchant ||
    topup !== expectedId ||
    s.client_reference_id !== topup ||
    s.livemode !== g.live
  )
    throw new PaymentConflict();
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<Row>(
      sql`SELECT ${columns} FROM topups WHERE id=${topup} AND tenant=${tenant} AND buyer=${buyer} AND merchant=${g.merchant} FOR UPDATE`
    );
    if (
      !row ||
      row.live !== g.live ||
      row.cents !== String(s.amount_total) ||
      (row.session_id && row.session_id !== s.id)
    )
      throw new PaymentConflict();
    if (row.state === 'paid') {
      if (s.payment_status === 'paid' && row.payment_id !== s.payment_intent) throw new PaymentConflict();
      return 'paid';
    }
    if (s.payment_status === 'paid') {
      if (s.status !== 'complete' || !s.payment_intent) throw new PaymentConflict();
      await tx.execute(
        sql`UPDATE topups SET state='paid',review_needed=false,session_id=${s.id},payment_id=${s.payment_intent},paid_at=clock_timestamp() WHERE id=${topup}`
      );
      await post(tx, tenant, `topup:${topup}`, 'stripe_clearance', `wallet:${buyer}`, BigInt(row.cents));
      return 'paid';
    }
    const state = s.status === 'expired' || row.state === 'expired' ? 'expired' : 'pending';
    await tx.execute(
      sql`UPDATE topups SET session_id=${s.id},review_needed=false,state=${state} WHERE id=${topup}`
    );
    return state;
  });
}

async function resolve(db: Db, g: Gateway, row: Row) {
  if (!row || row.live !== g.live || row.state === 'expired' || row.state === 'paid')
    throw new PaymentConflict();
  // 新建响应丢失时用原始幂等键恢复。超过窗口进入人工核对，禁止创建第二张收银单。
  if (!row.session_id && !row.recent) throw new PaymentUnknown();
  await verifyAccount(g);
  let raw: unknown;
  try {
    raw = row.session_id
      ? await g.stripe.checkout.sessions.retrieve(row.session_id)
      : await g.stripe.checkout.sessions.create(
          {
            mode: 'payment',
            adaptive_pricing: { enabled: false },
            allowed_payment_method_types: ['card'],
            client_reference_id: row.id,
            metadata: { merchant: g.merchant, tenant: row.tenant, buyer: row.buyer, topup: row.id },
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: 'cny',
                  unit_amount: Number(row.cents),
                  product_data: { name: 'AcctHub 钱包充值' },
                },
              },
            ],
            success_url: `${g.origin}/?topup=${row.id}`,
            cancel_url: `${g.origin}/`,
          },
          { idempotencyKey: `accthub-topup-${row.id}` }
        );
  } catch {
    throw new PaymentUnknown();
  }
  const session = parseSession(raw);
  const state = await confirm(db, g, session, row.id);
  return { state, url: session.url };
}

export async function start(db: Db, g: Gateway, { tenant, buyer }: Owner, requestId: string, cents: string) {
  if (tenant !== g.tenant) throw new PaymentConflict();
  await verifyAccount(g);
  await db.execute(sql`INSERT INTO topups(merchant,tenant,buyer,request_id,cents,live) VALUES(${g.merchant},${tenant},${buyer},${requestId},${cents},${g.live})
   ON CONFLICT(tenant,buyer,request_id) DO NOTHING`);
  const [row] = await db.execute<Row>(
    sql`SELECT ${columns} FROM topups WHERE tenant=${tenant} AND buyer=${buyer} AND merchant=${g.merchant} AND request_id=${requestId}`
  );
  if (!row || row.cents !== cents) throw new PaymentConflict();
  const { url, state } = await resolve(db, g, row);
  if (
    state !== 'pending' ||
    !url ||
    !URL.canParse(url) ||
    new URL(url).origin !== 'https://checkout.stripe.com'
  )
    throw new PaymentConflict();
  return { url };
}
export async function check(db: Db, g: Gateway, { tenant, buyer }: Owner, id: string) {
  if (tenant !== g.tenant) return null;
  const [row] = await db.execute<Row>(
    sql`SELECT ${columns} FROM topups WHERE tenant=${tenant} AND buyer=${buyer} AND merchant=${g.merchant} AND live=${g.live} AND id=${id}`
  );
  if (!row) return null;
  if (row.state === 'paid' || row.state === 'expired') return { state: row.state };
  const { state, url } = await resolve(db, g, row);
  return {
    state,
    url:
      state === 'pending' && url && URL.canParse(url) && new URL(url).origin === 'https://checkout.stripe.com'
        ? url
        : null,
  };
}

export async function history(db: Db, { tenant, buyer }: Owner) {
  return db.execute(sql`SELECT id,cents::text,state FROM topups WHERE tenant=${tenant} AND buyer=${buyer}
 ORDER BY (state IN ('pending','unknown')) DESC,created_at DESC,id LIMIT 50`);
}
