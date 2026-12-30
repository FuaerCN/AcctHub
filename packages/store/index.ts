import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { BuyCommand, Order } from '../contracts/store.ts';
import { creditReward, planCredit, refundSplit, spendCredit } from '../finance/credits.ts';
import { plan, settle } from '../finance/index.ts';
import { enqueue } from '../jobs/index.ts';
import { lockExistingBalance, post } from '../ledger/index.ts';
import { reserveCard } from './cards.ts';

import { lockedCheckout, lockRequest } from './checkout.ts';
import { releaseFunds } from './checkout-holds.ts';
import { Conflict } from './conflict.ts';
import { releaseSupply } from './consignment.ts';
import { captureForm } from './forms.ts';
import { checkLimit, flagOrder, needsReview } from './fulfillment.ts';
import { resolveSale } from './promotions.ts';

type Db = PostgresJsDatabase;
export type Actor = {
  receiptSku?: string;
  duty?: import('../contracts/staff.ts').Duty | null;
  tenant: string;
  buyer: string;
  role?: 'admin' | 'agent' | 'member';
};
export type Purchase = Order;

export { Conflict };

const fields = sql`id,sku,kind,title,price::text,promo_cents::text AS "promoCents",group_id,state`;

export async function buy(
  db: Db,
  actor: Actor,
  input: BuyCommand & {
    renewal?: true;
    confirmedTender?: string;
    procurementBranch?: string;
    fromCollection?: boolean;
  },
  channel: 'store' | 'reseller' = 'store',
  group?: { id: string; price: string },
  bundle?: { id: string; price: string },
  pricing?: { mode: 'bulk' | 'pick' | 'secret' | 'flash'; price: string; selection?: string; extra?: string }
) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    // 先确定请求归属。相同请求并发时，后到者在前一事务提交后重新读取。
    await lockRequest(tx, actor, input.requestId);
    const promo = BigInt(input.promoCents ?? '0');
    const ordinary = channel === 'store' && !group && !bundle && !pricing;
    if (
      [channel === 'reseller', group, bundle, pricing].filter(Boolean).length > 1 ||
      (!ordinary && input.coupon) ||
      (pricing && (pricing.mode === 'pick') !== Boolean(pricing.selection))
    )
      throw new Conflict('INVALID');
    if (promo < 0n || (promo > 0n && !ordinary)) throw new Conflict('INVALID');
    const [prior] = await tx.execute<
      Purchase & { instant: boolean; channel: string; bundle_id: string | null; coupon: string | null }
    >(
      sql`select ${fields},instant,channel,bundle_id,coupon from purchases where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId}`
    );
    if (prior) {
      if (input.form) await captureForm(tx, actor, input, true);
      if (
        prior.state === 'claimed' &&
        (await tx.execute(sql`select 1 from order_reversals where tenant=${tenant} and order_id=${prior.id}`))
          .length
      )
        prior.state = 'revoked';
      if (
        prior.bundle_id !== (bundle?.id ?? null) ||
        prior.channel !== channel ||
        prior.group_id !== (group?.id ?? null)
      )
        throw new Conflict('REQUEST_CHANGED');
      if (
        prior.instant !== (input.instant ?? false) ||
        prior.coupon !== (input.coupon ?? null) ||
        prior.sku !== input.sku ||
        BigInt(prior.promoCents ?? 0) !== promo ||
        prior.price !== input.expectedCents
      )
        throw new Conflict('REQUEST_CHANGED');
      return {
        ...(prior.state === 'reserved' && (await needsReview(tx, tenant, prior.id))
          ? { reviewPending: true }
          : {}),
        id: prior.id,
        group_id: prior.group_id,
        state: prior.state,
        price: prior.price,
        promoCents: prior.promoCents,
        sku: prior.sku,
        kind: prior.kind,
        title: prior.title,
      };
    }
    await checkLimit(tx, tenant, 'reserve');
    const hold = await lockedCheckout(tx, actor, input);
    if ((hold?.collector || hold?.cart_head) && !input.confirmedTender) throw new Conflict('INVALID');
    if (hold && !ordinary) throw new Conflict('REQUEST_CHANGED');
    if (hold)
      await tx.execute(sql`select 1 from offers where tenant=${tenant} and sku=${input.sku} for update`);
    const [item] = hold
      ? [
          {
            ...hold,
            available: 1,
            price: String(BigInt(hold.price) + BigInt(hold.discount)),
            retail: hold.retail ?? String(BigInt(hold.price) + BigInt(hold.discount)),
          },
        ]
      : await tx.execute<{
          instant: boolean;
          warranty_days: number;
          kind: 'license' | 'card';
          title: string;
          price: string;
          retail: string;
          cost: string;
          available: number;
        }>(
          sql`select instant,warranty_days,kind,title,price::text as retail,(case when ${channel === 'reseller'} then resale_price(tenant,${buyer},price,cost) when ${!group && !bundle && !pricing} then retail_price(tenant,${buyer},price,cost,member_bps) else price end)::text as price,cost::text,available from offers where (not ${channel === 'reseller'} or cost<=price) and published and restricted=${Boolean(pricing)} and tenant=${tenant} and sku=${input.sku} for update`
        );
    if (!item?.available) throw new Conflict('SOLD_OUT');
    const sale = await resolveSale(
      tx,
      actor,
      item,
      input,
      hold ? { heldDiscount: hold.discount } : 'purchase',
      pricing
        ? { kind: pricing.mode, price: pricing.price, extra: pricing.extra }
        : group
          ? { kind: 'group', price: group.price }
          : bundle
            ? { kind: 'bundle', price: bundle.price }
            : channel === 'reseller'
              ? { kind: 'reseller', price: item.price }
              : undefined
    );
    if (sale.price !== input.expectedCents) throw new Conflict('PRICE_CHANGED');
    const total = BigInt(sale.price);
    if (ordinary && !input.renewal && item.instant !== (input.instant ?? false)) throw new Conflict('STALE');
    const [supply] = await tx.execute<{ cents: string; max_units: number }>(
      sql`select cents::text,max_units from consignment_offers where tenant=${tenant} and sku=${input.sku}`
    );
    if (
      supply &&
      (!ordinary ||
        !input.confirmedTender ||
        !hold ||
        !item.instant ||
        item.kind !== 'license' ||
        item.cost !== supply.cents ||
        total < BigInt(supply.cents))
    )
      throw new Conflict('INVALID');
    if (supply) {
      const [usage] = await tx.execute<{ used: number }>(
        sql`select count(*)::int as used from consignment_orders c join purchases p on p.tenant=c.tenant and p.id=c.order_id where c.tenant=${tenant} and c.sku=${input.sku} and p.state<>'refunded'`
      );
      if (usage.used >= supply.max_units) throw new Conflict('SOLD_OUT');
    }
    if (hold) await releaseFunds(tx, actor, input.requestId);
    else await captureForm(tx, actor, input, false);
    const [order] =
      await tx.execute<Purchase>(sql`insert into purchases(procurement_branch,estimated_fee,from_collection,instant,list_price,price_kind,premium,promo_cents,bundle_id,group_id,channel,tenant,buyer,request_id,sku,kind,title,price,cost,warranty_days,coupon,discount)
 values(${input.procurementBranch ?? null},${input.confirmedTender ? sql`(select estimated_fee from payment_parts where tenant=${tenant} and buyer=${buyer} and checkout_id=${input.requestId} and request_id=${input.confirmedTender})` : sql`0`},${channel === 'reseller' && !!input.fromCollection},${ordinary && !input.renewal && item.instant},${hold && !hold.retail ? null : sale.retail},${hold && !hold.retail ? null : sale.kind},${sale.premium},${promo.toString()},${bundle?.id ?? null},${group?.id ?? null},${channel},${tenant},${buyer},${input.requestId},${input.sku},${item.kind},${item.title},${total.toString()},${item.cost},${item.warranty_days},${input.coupon ?? null},${sale.discount}) returning ${fields}`);
    if (hold)
      await tx.execute(
        sql`update checkouts set state='paid',order_id=${order.id},closed_at=clock_timestamp() where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId}`
      );
    else
      await tx.execute(
        sql`update offers set version=version+1,available=available-1 where tenant=${tenant} and sku=${input.sku}`
      );
    if (item.kind === 'card') await reserveCard(tx, tenant, input.sku, order.id, pricing?.selection);
    await plan(tx, tenant, buyer, order.id);
    if (ordinary && promo === 0n) await planCredit(tx, tenant, order.id);
    await post(
      tx,
      tenant,
      `reserve:${order.id}`,
      channel === 'reseller' && input.fromCollection ? `collection_pending:${order.id}` : `wallet:${buyer}`,
      'unearned',
      sale.cash
    );
    if (promo > 0n && !(await spendCredit(tx, tenant, buyer, order.id, promo)))
      throw new Conflict('INSUFFICIENT');
    const reviewPending =
      channel === 'store' && !group && !bundle && !pricing && (await flagOrder(tx, tenant, order.id, total));
    await enqueue(tx, tenant, `reserved:${order.id}`, { orderId: order.id, state: order.state });
    if (supply) {
      await tx.execute(
        sql`insert into consignment_orders(tenant,sku,order_id) values(${tenant},${input.sku},${order.id})`
      );
      return order;
    }
    if (ordinary && !input.renewal && item.instant && !reviewPending) {
      await finish(tx, actor, order.id, 'claimed');
      return { ...order, state: 'claimed' as const };
    }
    return reviewPending ? { ...order, reviewPending: true } : order;
  });
}

export async function finish(
  db: Db,
  { tenant, buyer }: Actor,
  id: string,
  target: 'claimed' | 'refunded',
  channel: 'store' | 'reseller' = 'store',
  groupId?: string
) {
  return db.transaction(async (tx) => {
    const [order] = await tx.execute<Purchase & { cost: string }>(
      sql`select ${fields},cost::text from purchases where tenant=${tenant} and buyer=${buyer} and id=${id} and channel=${channel} for update`
    );
    if (!order) return null;
    if (order.group_id) {
      const [group] = await tx.execute<{ state: string }>(
        sql`select state from group_sales where tenant=${tenant} and id=${order.group_id}`
      );
      if (
        target === 'claimed'
          ? group?.state !== 'formed'
          : group?.state !== 'expired' || groupId !== order.group_id
      )
        throw new Conflict('ORDER_FINAL');
    } else if (groupId) throw new Conflict('ORDER_FINAL');
    const { cost, ...result } = order;
    // 分销只使用现金钱包，首次交付和按请求号读取应返回相同字段。
    if (channel === 'reseller') delete result.promoCents;
    if (
      order.state === 'claimed' &&
      (await tx.execute(sql`select 1 from order_reversals where tenant=${tenant} and order_id=${id}`)).length
    )
      throw new Conflict('ORDER_FINAL');
    if (order.state === target) return result;
    if (order.state !== 'reserved') throw new Conflict('ORDER_FINAL');
    if (target === 'refunded') {
      if (channel === 'store') {
        const [source] = await tx.execute<{ request_id: string }>(
          sql`select request_id from checkouts where tenant=${tenant} and buyer=${buyer} and order_id=${id} and supply_order is not null`
        );
        if (source) await releaseSupply(tx, tenant, buyer, source.request_id);
      }
      const [returned] = await tx.execute<{ cost: string }>(
        sql`update offers set version=version+1,available=available+1 where tenant=${tenant} and sku=${order.sku} returning cost::text`
      );
      await tx.execute(
        sql`update coupons set remaining=remaining+1 where tenant=${tenant} and code=(select coupon from purchases where tenant=${tenant} and id=${id})`
      );
      if (order.kind === 'card') {
        const released = await tx.execute(
          sql`update stock_cards set order_id=null where tenant=${tenant} and order_id=${id} returning id`
        );
        if (released.length !== 1) throw new Error('卡密释放失败');
      }
      // 和领取保持先预收款、后库存。商品、优惠券等业务行都在凭证之前锁定。
      await refundSplit(tx, tenant, buyer, id, BigInt(order.price), BigInt(order.promoCents ?? 0));
      // 未领取期间可能调过成本。回库按现价重估库存，保留原交易成本。
      const delta = BigInt(returned.cost) - BigInt(cost);
      if (delta !== 0n) {
        await tx.execute(
          sql`insert into stock_returns(tenant,order_id,current_cost) values (${tenant},${id},${returned.cost})`
        );
        await post(
          tx,
          tenant,
          `restock:${id}`,
          delta > 0n ? 'inventory' : 'inventory_adjustment',
          delta > 0n ? 'inventory_adjustment' : 'inventory',
          delta > 0n ? delta : -delta
        );
      }
    } else {
      if (
        (
          await tx.execute(
            sql`select 1 from consignment_orders where tenant=${tenant} and order_id=${id} and supplier_order is null`
          )
        ).length
      )
        throw new Conflict('REVIEW_REQUIRED');
      if (await needsReview(tx, tenant, id)) throw new Conflict('REVIEW_REQUIRED');
      // 卡密领取快照会读取商品。与下单保持先商品再账本的加锁顺序。
      if (order.kind === 'card')
        await tx.execute(sql`select 1 from offers where tenant=${tenant} and sku=${order.sku} for share`);
      // 分销即时下单已经持有预收款。单独领取也必须先锁预收款，避免先占收入再等预收款。
      await lockExistingBalance(tx, tenant, 'unearned');
      await post(tx, tenant, `sale:${id}`, 'unearned', 'sales', BigInt(order.price));
      if (BigInt(cost) > 0n) await post(tx, tenant, `cost:${id}`, 'cost_of_sales', 'inventory', BigInt(cost));
      // 分销与组合购买已在外层事务锁定账本。超额则连同凭证、库存和余额一起回滚。
      await checkLimit(tx, tenant, 'claim');
    }
    await tx.execute(
      sql`update purchases set state=${target},finished_at=clock_timestamp() where id=${id} and tenant=${tenant}`
    );
    if (target === 'claimed') {
      await settle(tx, tenant, id);
      await creditReward(tx, tenant, id);
    }
    await enqueue(tx, tenant, `${target}:${id}`, { orderId: id, state: target });
    return { ...result, state: target };
  });
}
