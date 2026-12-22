import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { type OrderWarrantyStatus, resolveOrderWarrantySnapshot } from '@shared/index';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import {
  type OrderRow,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  upstreamSources,
} from '../../db/schema/index';
import type { Env } from '../../env';
import { readDeliveryPayload } from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { notLockedByActiveSelectableOrderSql } from '../commerce/commerce.repo';
import { buyerOrderNumber } from './orders.access';

/** 按商品 ID 查询质保兜底配置（供结账幂等恢复与支付单状态轮询补齐质保快照） */
export async function findProductWarrantyByIdRepo(
  db: AppDatabase,
  productId: number
): Promise<
  | {
      prodWarrantyType: string | null;
      prodWarrantyDays: number | null;
      prodWarrantySummary: string | null;
    }
  | undefined
> {
  const rows = await db
    .select({
      prodWarrantyType: products.warrantyType,
      prodWarrantyDays: products.warrantyDays,
      prodWarrantySummary: products.warrantySummary,
    })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return rows[0];
}

export interface TicketOrderUpstreamInfo {
  fulfillment_source: string;
  upstream_source_id: number | null;
  upstream_source_name: string;
  upstream_order_no: string;
  upstream_cost_total: number;
  upstream_status: string;
  upstream_error: string;
  net_profit: number;
  has_bindings: boolean;
}

export interface TicketOrderSnapshot {
  order_no: string;
  product_id: number;
  product_title: string;
  spec_id?: string;
  spec_name: string;
  quantity: number;
  unit_price: number;
  total_amount: number;
  status: string;
  payment_method: string;
  channel: string;
  tenant_slug: string | null;
  contact_email: string;
  created_at: string;
  delivered_payload?: string;
  warranty: OrderWarrantyStatus;
  upstream_info?: TicketOrderUpstreamInfo | null;
}

/** 将 Drizzle OrderRow 转为面向买家的脱敏订单对象（剥离成本、货源 ID、查单密码等敏感列） */
export async function sanitizeOrderForUser(
  env: Env,
  row: OrderRow,
  productWarranty?: {
    prodWarrantyType?: string | null;
    prodWarrantyDays?: number | null;
    prodWarrantySummary?: string | null;
  }
) {
  const warranty = resolveOrderWarrantySnapshot({
    orderWarrantyType: row.warrantyType,
    orderWarrantyDays: row.warrantyDays,
    orderWarrantySummary: row.warrantySummary,
    orderCreatedAt: row.createdAt,
    orderDeliveredAt: row.deliveredAt,
    prodWarrantyType: productWarranty?.prodWarrantyType,
    prodWarrantyDays: productWarranty?.prodWarrantyDays,
    prodWarrantySummary: productWarranty?.prodWarrantySummary,
  });

  return {
    id: row.id,
    order_no: buyerOrderNumber(row),
    public_order_no: row.publicOrderNo,
    user_id: row.userId,
    agent_id: row.agentId,
    tenant_slug: row.tenantSlug,
    contact_email: row.contactEmail,
    product_id: row.productId,
    product_title: row.productTitle,
    spec_id: row.specId,
    spec_name: row.specName,
    quantity: row.quantity,
    unit_price: row.unitPrice,
    total_amount: row.totalAmount,
    discount_amount: row.discountAmount,
    coupon_code: row.couponCode,
    coupon_discount: row.couponDiscount,
    promo_used_amount: Number(row.promoUsedAmount || 0),
    commission_amount: row.commissionAmount,
    payment_method: row.paymentMethod,
    channel: row.channel,
    status: row.status,
    custom_inputs_json: row.customInputsJson,
    delivered_payload:
      row.status === 'delivered' ? await readDeliveryPayload(env, row.orderNo, row.deliveredPayload) : '',
    payment_intent_no: row.paymentIntentNo,
    payment_expires_at: row.paymentExpiresAt,
    created_at: row.createdAt,
    locked: false as const,
    warranty,
  };
}

interface ScopedTicketOrderSnapshot {
  snapshot: TicketOrderSnapshot;
  orderAgentId: number;
  orderUserId: number | null;
  rawDeliveredPayload: string;
}

function isTicketAuthorizedForOrder(
  ticket: Record<string, unknown>,
  entry: ScopedTicketOrderSnapshot
): boolean {
  const rawSiteId = ticket.site_agent_id ?? ticket.siteAgentId;
  if (rawSiteId !== undefined && rawSiteId !== null && Number(rawSiteId) !== entry.orderAgentId) {
    return false;
  }
  const hasUserField = 'user_id' in ticket || 'userId' in ticket;
  if (hasUserField) {
    const rawUserId = ticket.user_id ?? ticket.userId;
    const ticketUserId = rawUserId !== undefined && rawUserId !== null ? Number(rawUserId) : null;
    if (ticketUserId !== entry.orderUserId) {
      return false;
    }
  }
  if (entry.orderUserId === null && ('contact_email' in ticket || 'contactEmail' in ticket)) {
    const ticketEmail = String(ticket.contact_email ?? ticket.contactEmail ?? '')
      .trim()
      .toLowerCase();
    const orderEmail = entry.snapshot.contact_email.trim().toLowerCase();
    if (!ticketEmail || ticketEmail !== orderEmail) {
      return false;
    }
  }
  return true;
}

/** 使用纯 Drizzle ORM 批量按订单号加载工单关联的订单与质保快照（保留租户与归属用户元数据用于越权校验） */
async function loadOrderSnapshotsByOrderNos(
  env: Env,
  orderNos: string[],
  includeUpstream = false
): Promise<Map<string, ScopedTicketOrderSnapshot>> {
  const result = new Map<string, ScopedTicketOrderSnapshot>();
  const unique = Array.from(new Set(orderNos.map((s) => s.trim()).filter(Boolean)));
  if (unique.length === 0) return result;

  const db = createDb(env.DB);
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    const rows = await db
      .select({
        order: orders,
        prodStockMode: products.stockMode,
        prodBundleItemsJson: products.bundleItemsJson,
        prodWarrantyType: products.warrantyType,
        prodWarrantyDays: products.warrantyDays,
        prodWarrantySummary: products.warrantySummary,
        upstreamSourceName: upstreamSources.name,
      })
      .from(orders)
      .leftJoin(products, eq(products.id, orders.productId))
      .leftJoin(upstreamSources, eq(upstreamSources.id, orders.upstreamSourceId))
      .where(inArray(orders.orderNo, chunk));

    const productIds = Array.from(new Set(rows.map((r) => r.order.productId)));
    const bindingSpecCountMap = new Map<string, number>();
    const upstreamOnlySpecSet = new Set<string>();
    const localCardSpecCountMap = new Map<string, number>();
    if (includeUpstream && productIds.length > 0) {
      const [bindRows, localRows] = await Promise.all([
        db
          .select({
            productId: productUpstreamBindings.productId,
            specId: productUpstreamBindings.specId,
            isEnabled: productUpstreamBindings.isEnabled,
            fulfillmentMode: productUpstreamBindings.fulfillmentMode,
            sourceStatus: upstreamSources.status,
          })
          .from(productUpstreamBindings)
          .leftJoin(upstreamSources, eq(upstreamSources.id, productUpstreamBindings.sourceId))
          .where(inArray(productUpstreamBindings.productId, productIds)),
        db
          .select({
            productId: productCards.productId,
            specId: productCards.specId,
            c: sql<number>`count(*)`,
          })
          .from(productCards)
          .where(
            and(
              eq(productCards.ownerAgentId, 0),
              inArray(productCards.productId, productIds),
              eq(productCards.status, 'available'),
              eq(productCards.isLoop, 0),
              lte(productCards.selectFee, 0),
              notLockedByActiveSelectableOrderSql(db)
            )
          )
          .groupBy(productCards.productId, productCards.specId),
      ]);
      for (const b of bindRows) {
        const key = `${Number(b.productId)}:${b.specId || 'default'}`;
        if (b.fulfillmentMode === 'upstream_only') upstreamOnlySpecSet.add(key);
        if (Number(b.isEnabled) === 1 && b.sourceStatus === 'active') {
          bindingSpecCountMap.set(key, (bindingSpecCountMap.get(key) ?? 0) + 1);
        }
      }
      for (const lc of localRows) {
        localCardSpecCountMap.set(`${Number(lc.productId)}:${lc.specId || 'default'}`, Number(lc.c));
      }
    }

    for (const r of rows) {
      const o = r.order;
      const specKey = `${o.productId}:${o.specId || 'default'}`;
      const warranty = resolveOrderWarrantySnapshot({
        orderWarrantyType: o.warrantyType,
        orderWarrantyDays: o.warrantyDays,
        orderWarrantySummary: o.warrantySummary,
        orderCreatedAt: o.createdAt,
        orderDeliveredAt: o.deliveredAt,
        prodWarrantyType: r.prodWarrantyType,
        prodWarrantyDays: r.prodWarrantyDays,
        prodWarrantySummary: r.prodWarrantySummary,
      });
      const totalAmount = Number(o.totalAmount || 0);
      const commissionAmount = Number(o.commissionAmount || 0);
      const upCost = Number(o.upstreamCostTotal || 0);
      const eligibleForAutoReplace =
        Number(o.productOwnerAgentId || 0) === 0 &&
        r.prodStockMode !== 'seats' &&
        normalizeBundleItems(r.prodBundleItemsJson).length === 0;
      const canLocalReplace =
        eligibleForAutoReplace &&
        (r.prodStockMode || 'cards') === 'cards' &&
        !upstreamOnlySpecSet.has(specKey) &&
        (localCardSpecCountMap.get(specKey) ?? 0) > 0;
      const upInfo: TicketOrderUpstreamInfo | null = includeUpstream
        ? {
            fulfillment_source: o.fulfillmentSource || 'local',
            upstream_source_id: o.upstreamSourceId ?? null,
            upstream_source_name: r.upstreamSourceName || '',
            upstream_order_no: o.upstreamOrderNo || '',
            upstream_cost_total: upCost,
            upstream_status: o.upstreamStatus || 'none',
            upstream_error: o.upstreamError || '',
            net_profit: Number((totalAmount - commissionAmount - upCost).toFixed(2)),
            has_bindings:
              eligibleForAutoReplace && ((bindingSpecCountMap.get(specKey) ?? 0) > 0 || canLocalReplace),
          }
        : null;

      result.set(o.orderNo, {
        orderAgentId: Number(o.agentId || 0),
        orderUserId: o.userId !== null && o.userId !== undefined ? Number(o.userId) : null,
        rawDeliveredPayload: o.deliveredPayload || '',
        snapshot: {
          order_no: o.orderNo,
          product_id: o.productId,
          product_title: o.productTitle,
          spec_id: o.specId || 'default',
          spec_name: o.specName || '',
          quantity: o.quantity,
          unit_price: o.unitPrice,
          total_amount: totalAmount,
          status: o.status,
          payment_method: o.paymentMethod,
          channel: o.channel,
          tenant_slug: o.tenantSlug ?? null,
          contact_email: o.contactEmail,
          created_at: o.createdAt,
          ...(includeUpstream ? { upstream_info: upInfo } : {}),
          warranty,
        },
      });
    }
  }

  return result;
}

/** 批量将订单质保快照挂载至工单列表（强制核对 site_agent_id 与 user_id 归属一致性，避免跨租户或跨用户订单凭证泄露） */
export async function attachOrderInfoToTickets<T extends Record<string, unknown>>(
  env: Env,
  tickets: T[],
  includePayload = false,
  includeUpstream = false
): Promise<Array<T & { order_info: TicketOrderSnapshot | null }>> {
  const orderNos = tickets.map((t) => String(t.order_no || '').trim()).filter(Boolean);
  const map = await loadOrderSnapshotsByOrderNos(env, orderNos, includeUpstream);
  const decryptedCache = new Map<string, string>();

  return Promise.all(
    tickets.map(async (t) => {
      const orderNo = String(t.order_no || '').trim();
      const entry = orderNo ? map.get(orderNo) : undefined;
      if (!entry || !isTicketAuthorizedForOrder(t, entry)) {
        return { ...t, order_info: null };
      }
      if (!includePayload || entry.snapshot.status !== 'delivered') {
        return { ...t, order_info: entry.snapshot };
      }
      let plain = decryptedCache.get(orderNo);
      if (plain === undefined) {
        plain = await readDeliveryPayload(env, orderNo, entry.rawDeliveredPayload);
        decryptedCache.set(orderNo, plain);
      }
      return {
        ...t,
        order_info: {
          ...entry.snapshot,
          delivered_payload: plain,
        },
      };
    })
  );
}
