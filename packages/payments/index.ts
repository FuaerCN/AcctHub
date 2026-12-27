import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import Stripe from 'stripe';
import { z } from 'zod';
import { post } from '../ledger/index.ts';

type Db = PostgresJsDatabase;
type Owner = { tenant: string; buyer: string };
export type Gateway = { stripe: Stripe; live: boolean; origin: string; secret: string };
export function gateway(): Gateway | undefined {
  const { STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: secret, STORE_ORIGIN: origin } = process.env;
  if (
    !key ||
    !/^sk_(live|test)_/.test(key) ||
    !secret?.startsWith('whsec_') ||
    !origin ||
    !URL.canParse(origin)
  )
    return;
  const parsed = new URL(origin);
  const live = key.startsWith('sk_live_');
  if (
    parsed.origin !== origin ||
    !(
      parsed.protocol === 'https:' ||
      (!live && parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))
    )
  )
    return;
  return { stripe: new Stripe(key, { timeout: 9000, maxNetworkRetries: 0 }), secret, live, origin };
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
  metadata: z.object({ tenant: z.uuid(), buyer: z.uuid(), topup: z.uuid() }),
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
  if (topup !== expectedId || s.client_reference_id !== topup || s.livemode !== g.live)
    throw new PaymentConflict();
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<Row>(
      sql`SELECT ${columns} FROM topups WHERE id=${topup} AND tenant=${tenant} AND buyer=${buyer} FOR UPDATE`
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
            metadata: { tenant: row.tenant, buyer: row.buyer, topup: row.id },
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
  await db.execute(sql`INSERT INTO topups(tenant,buyer,request_id,cents,live) VALUES(${tenant},${buyer},${requestId},${cents},${g.live})
   ON CONFLICT(tenant,buyer,request_id) DO NOTHING`);
  const [row] = await db.execute<Row>(
    sql`SELECT ${columns} FROM topups WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${requestId}`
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
  const [row] = await db.execute<Row>(
    sql`SELECT ${columns} FROM topups WHERE tenant=${tenant} AND buyer=${buyer} AND id=${id}`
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
