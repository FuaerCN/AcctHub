import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { externalProviders, paymentRestriction } from '../contracts/payment-policy.ts';
import { holdRefund } from '../finance/refund-routing.ts';
import { checkoutHolds } from '../ledger/holds.ts';
import { post } from '../ledger/index.ts';
import { cancelCheckout, lockRequest } from './checkout.ts';
import { holdFunds } from './checkout-holds.ts';
import { deliverSupply } from './consignment.ts';
import { type Actor, buy, Conflict } from './index.ts';

export const tender = z
  .strictObject({
    provider: z.enum(externalProviders),
    method: z.enum(['alipay', 'wxpay', 'TRC20', 'ERC20', 'BEP20']).optional(),
    cents: z.string().regex(/^[1-9]\d{0,7}$/),
  })
  .refine(({ provider, method }) =>
    provider === 'epay'
      ? ['alipay', 'wxpay'].includes(method ?? '')
      : provider === 'usdt'
        ? ['TRC20', 'ERC20', 'BEP20'].includes(method ?? '')
        : !method
  );
type Provider = z.infer<typeof tender>['provider'];
export function preparePayment(db: Db, { tenant, buyer }: Actor, id: string, input: z.infer<typeof tender>) {
  return db.transaction(async (tx) => {
    const [checkout] = await tx.execute<{
      cart: string | null;
      due: string;
      collector: string | null;
      providers: string[];
    }>(sql`select cart_head as cart,collector,collection_providers as providers,case when cart_head is null then (price-promo_cents)::text else (select sum(i.price)::text from checkouts i where (i.tenant,i.buyer,i.cart_head)=(h.tenant,h.buyer,h.request_id)) end as due from checkouts h
      where tenant=${tenant} and buyer=${buyer} and request_id=${id} and state='pending' and expires_at>clock_timestamp() for update`);
    if (!checkout) throw new Conflict('ORDER_FINAL');
    const { provider, cents } = input;
    if (
      (checkout.cart && checkout.cart !== id) ||
      paymentRestriction(provider, BigInt(cents), {
        cart: !!checkout.cart,
        collector: checkout.collector ? checkout.providers : undefined,
        due: BigInt(checkout.due),
      })
    )
      throw new Conflict('INVALID');
    const method = input.method ?? '';
    const [prior] = await tx.execute<{
      requestId: string;
      cents: string;
    }>(sql`select request_id as "requestId",cents::text from checkout_payments
      where tenant=${tenant} and buyer=${buyer} and checkout_id=${id} and provider=${provider} and method=${method} and cents=${cents}`);

    const due = BigInt(checkout.due);
    if (prior) return prior;
    if (BigInt(cents) !== due) {
      const held = (await checkoutHolds(tx, tenant, buyer, id)).find((r) => r.debit === `wallet:${buyer}`);
      if (!held) await holdFunds(tx, { tenant, buyer }, id, 'wallet', due - BigInt(cents));
      else if (BigInt(held.cents) !== due - BigInt(cents)) throw new Conflict('PRICE_CHANGED');
    }
    const bps = z.coerce
      .number()
      .int()
      .min(0)
      .max(10000)
      .parse(process.env[`CHECKOUT_FEE_BPS_${provider.toUpperCase()}`] ?? 0);
    const estimate = (BigInt(cents) * BigInt(bps) + 9999n) / 10000n;
    const [budget] = checkout.cart
      ? await tx.execute(sql`select 1 from (
 select m.margin,h.price,sum(h.price) over(order by h.sku) as cumulative
 from checkouts h left join payment_margins m using(tenant,buyer,request_id)
 where h.tenant=${tenant} and h.buyer=${buyer} and h.cart_head=${id}
 ) a having bool_and(coalesce(margin>=fee_share(${String(estimate)},${cents},cumulative,price),false))`)
      : await tx.execute(
          sql`select 1 from payment_margins where tenant=${tenant} and buyer=${buyer} and request_id=${id} and margin>=${String(estimate)}`
        );
    if (!budget) throw new Conflict('PRICE_CHANGED');
    const [payment] = await tx.execute<{
      requestId: string;
      cents: string;
    }>(sql`insert into checkout_payments(tenant,buyer,checkout_id,provider,method,cents,estimated_fee)
      values(${tenant},${buyer},${id},${provider},${method},${cents},${String(estimate)}) returning request_id as "requestId",cents::text`);
    return payment;
  });
}

// 收款和履约共用外层事务。已验证款项只记一次，履约拒绝时保留待处理的资金来源。
export async function receive(
  tx: Db,
  provider: Provider,
  row: { tenant: string; buyer: string; request_id: string; id: string; cents: string }
) {
  const { tenant, buyer, id, cents } = row;
  const [link] = await tx.execute<{
    checkout_id: string;
    cents: string;
  }>(sql`select checkout_id,cents::text from checkout_payments
    where tenant=${tenant} and buyer=${buyer} and provider=${provider} and request_id=${row.request_id} and cents=${cents} and state='pending' for update`);
  if (link) await lockRequest(tx, { tenant, buyer }, link.checkout_id);
  const [held] = link
    ? await tx.execute<{
        cart: string | null;
        instant: boolean;
        sku: string;
        price: string;
        coupon: string | null;
        promo: string | null;
      }>(sql`select cart_head as cart,instant,sku,price::text,coupon,nullif(promo_cents,0)::text as promo from checkouts
      where tenant=${tenant} and buyer=${buyer} and request_id=${link.checkout_id} and state='pending' and expires_at>clock_timestamp() for update`)
    : [];
  if (held) await tx.execute(sql`select 1 from offers where tenant=${tenant} and sku=${held.sku} for update`);
  await post(
    tx,
    tenant,
    `${provider === 'stripe' ? 'topup' : provider}:${id}`,
    `${provider}_clearance`,
    `wallet:${buyer}`,
    BigInt(cents)
  );
  if (!link) return;
  let applied = false;
  if (held && cents === link.cents) {
    try {
      if (held.cart) {
        await tx.transaction(async (inner) => {
          const lines = await inner.execute<{ request_id: string; sku: string; price: string }>(
            sql`select request_id,sku,price::text from checkouts where tenant=${tenant} and buyer=${buyer} and cart_head=${link.checkout_id} order by sku for update`
          );
          if (lines.length < 2 || lines.reduce((n, i) => n + BigInt(i.price), 0n) !== BigInt(cents))
            throw new Conflict('PRICE_CHANGED');
          for (const line of lines) {
            const order = await buy(
              inner,
              { tenant, buyer },
              {
                confirmedTender: row.request_id,
                requestId: line.request_id,
                sku: line.sku,
                instant: true,
                expectedCents: line.price,
              }
            );
            if (order.state !== 'claimed') throw new Conflict('INVALID');
          }
        });
      } else
        await buy(
          tx,
          { tenant, buyer },
          {
            confirmedTender: row.request_id,
            requestId: link.checkout_id,
            sku: held.sku,
            instant: held.instant,
            expectedCents: held.price,
            coupon: held.coupon ?? undefined,
            promoCents: held.promo ?? undefined,
          }
        );
      applied = true;
    } catch (error) {
      const reason = error instanceof Error ? error.cause : null;
      if (
        !(error instanceof Conflict) &&
        !(
          reason instanceof Error &&
          'constraint_name' in reason &&
          ['ledger_wallet_nonnegative', 'trading_paused'].includes(String(reason.constraint_name))
        )
      )
        throw error;
    }
  }
  await tx.execute(sql`update checkout_payments set state=${applied ? 'applied' : 'unallocated'},receipt_id=${id},received_at=clock_timestamp()
    where request_id=${row.request_id} and tenant=${tenant} and buyer=${buyer}`);
  if (applied) {
    const [pending] = await tx.execute<{ id: string }>(
      sql`select p.id from purchases p join consignment_orders c on c.tenant=p.tenant and c.order_id=p.id where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${link.checkout_id}`
    );
    if (pending) {
      try {
        await deliverSupply(tx, pending.id, { tenant, buyer }, true);
      } catch (error) {
        const cause = error instanceof Error ? error.cause : null;
        if (
          !(error instanceof Conflict) &&
          !(
            cause instanceof Error &&
            'constraint_name' in cause &&
            ['ledger_wallet_nonnegative', 'trading_paused'].includes(String(cause.constraint_name))
          )
        )
          throw error;
      }
    }
  }
  if (!applied) {
    if (held) await cancelCheckout(tx, { tenant, buyer }, link.checkout_id);
    await holdRefund(tx, tenant, { payment: row.request_id });
  }
}

export async function paymentCollector(
  db: Db,
  { tenant, buyer }: Actor,
  id: string,
  provider: 'alipay' | 'epay'
) {
  const [route] = await db.execute<{ collector: string | null; merchant: string | null }>(
    sql`select h.collector,h.collection_merchant as merchant from checkout_payments p join checkouts h on h.tenant=p.tenant and h.buyer=p.buyer and h.request_id=p.checkout_id where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${id} and p.provider=${provider}`
  );
  return route;
}
