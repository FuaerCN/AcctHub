import type { adminOrdersSearchQuerySchema } from '@shared/contracts/risk.contract';
import type { z } from 'zod';
import type { Env } from '../../env';
import { readDeliveryPayload } from '../../infra/credential-storage';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { findOrderByNo } from '../payment/payment.order.repo';
import { findPaymentIntentByNoRepo, searchAdminOrdersRepo } from './admin.orders-cards.repo';

type AdminOrderSearchQuery = z.infer<typeof adminOrdersSearchQuerySchema>;

/** 总控订单高级检索（支持单号/邮箱/买家 IP 搜索，以及状态、支付方式筛选与分页） */
export async function searchAdminOrders(env: Env, query: AdminOrderSearchQuery) {
  const { total, rows } = await searchAdminOrdersRepo(createDb(env.DB), query);

  return {
    total,
    page: query.page,
    page_size: query.page_size,
    items: rows.map((o) => ({
      id: o.id,
      order_no: o.orderNo,
      public_order_no: o.publicOrderNo,
      product_id: o.productId,
      product_title: o.productTitle,
      spec_id: o.specId,
      spec_name: o.specName,
      quantity: o.quantity,
      unit_price: o.unitPrice,
      total_amount: o.totalAmount,
      payment_fee_amount: Number(o.paymentFeeAmount || 0),
      discount_amount: o.discountAmount,
      promo_used_amount: o.promoUsedAmount,
      commission_amount: o.commissionAmount,
      contact_email: o.contactEmail,
      buyer_ip: o.buyerIp || '',
      payment_method: o.paymentMethod,
      channel: o.channel,
      status: o.status,
      risk_flag: o.riskFlag || '',
      risk_note: o.riskNote || '',
      fulfillment_source: o.fulfillmentSource,
      upstream_error: o.upstreamError,
      agent_id: o.agentId,
      tenant_slug: o.tenantSlug,
      created_at: o.createdAt,
    })),
  };
}

/** 总控订单完整详情（含解密已发卡密、买家自定义表单、买家 IP、风控原因与支付流水） */
export async function getAdminOrderDetail(env: Env, orderNo: string) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) throw Errors.notFound('订单不存在');
  const [deliveredPlain, intent] = await Promise.all([
    order.deliveredPayload
      ? readDeliveryPayload(env, order.orderNo, order.deliveredPayload)
      : Promise.resolve(''),
    order.paymentIntentNo ? findPaymentIntentByNoRepo(db, order.paymentIntentNo) : Promise.resolve(null),
  ]);

  return {
    order: {
      id: order.id,
      order_no: order.orderNo,
      public_order_no: order.publicOrderNo,
      user_id: order.userId,
      agent_id: order.agentId,
      tenant_slug: order.tenantSlug,
      product_id: order.productId,
      product_owner_agent_id: order.productOwnerAgentId,
      product_title: order.productTitle,
      spec_id: order.specId,
      spec_name: order.specName,
      quantity: order.quantity,
      unit_price: order.unitPrice,
      total_amount: order.totalAmount,
      payment_fee_amount: Number(order.paymentFeeAmount || 0),
      discount_amount: order.discountAmount,
      coupon_code: order.couponCode,
      coupon_discount: order.couponDiscount,
      promo_used_amount: order.promoUsedAmount,
      commission_amount: order.commissionAmount,
      contact_email: order.contactEmail,
      buyer_ip: order.buyerIp || '',
      payment_method: order.paymentMethod,
      settlement_mode: order.settlementMode,
      channel: order.channel,
      status: order.status,
      risk_flag: order.riskFlag || '',
      risk_note: order.riskNote || '',
      fulfillment_source: order.fulfillmentSource,
      upstream_order_no: order.upstreamOrderNo,
      upstream_cost_total: order.upstreamCostTotal,
      upstream_status: order.upstreamStatus,
      upstream_error: order.upstreamError,
      custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
      delivered_payload: deliveredPlain,
      warranty_type: order.warrantyType,
      warranty_days: order.warrantyDays,
      warranty_summary: order.warrantySummary,
      created_at: order.createdAt,
    },
    payment_intent: intent
      ? {
          intent_no: intent.intentNo,
          provider: intent.provider,
          currency: intent.currency,
          amount_cny: intent.amountCny,
          pay_amount: intent.payAmount,
          status: intent.status,
          fulfill_status: intent.fulfillStatus,
          provider_trade_no: intent.providerTradeNo,
          paid_at: intent.paidAt,
          created_at: intent.createdAt,
        }
      : null,
  };
}
