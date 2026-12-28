import { z } from 'zod';
import { type Order, order } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { getAuthToken } from './http';
import { yuan } from './platform';
/**
 * 下单、查单与异步收银台支付（Orders & Payments）领域 API 客户端
 */

import type { OrderRecord, PaymentIntentInfo } from '../types';
import { apiRequest } from './http';

export interface CheckoutResult {
  order: OrderRecord;
  balance?: number;
  idempotent_replay?: boolean;
  requires_payment?: boolean;
  payment_intent?: PaymentIntentInfo;
}

export function record(row: Order): OrderRecord {
  const amount = yuan(row.price);
  return {
    order_no: row.id,
    product_title: row.title,
    spec_name: '',
    quantity: 1,
    unit_price: amount,
    total_amount: amount,
    status: row.reviewPending
      ? 'risk_review'
      : {
          forming: 'grouping',
          claimed: 'delivered',
          reserved: 'paid',
          refunded: 'refunded',
          revoked: 'revoked',
        }[row.state],
    payment_method: row.external?.provider ?? 'balance',
    contact_email: '',
    delivered_payload: '',
    created_at: row.createdAt ?? '',
    delivered_at: row.state === 'claimed' ? row.finishedAt : null,
  };
}
function requestId(value?: string) {
  return z.uuid().parse(value?.replace(/^ord_/, ''));
}
export function session() {
  const token = getAuthToken();
  if (!token) throw new Error('UNAUTHORIZED');
  return token;
}
export const ordersApi = {
  finish: async (id: string, action: 'claim' | 'refund') =>
    record(
      await api(order, session(), `/orders/${z.uuid().parse(id)}/${action}`, { method: 'POST', body: '{}' })
    ),
  createOrder: async (payload: {
    sku: string;
    saleId?: string;
    expectedCents: string;
    product_id: number;
    spec_id?: string;
    quantity: number;
    contact_email: string;
    query_password?: string;
    payment_method: string;
    coupon_code?: string;
    use_promo_balance?: boolean;
    custom_inputs?: Record<string, string>;
    idempotency_key?: string;
    checkout_secret?: string;
    turnstile_token?: string;
    access_code?: string;
    group_buy_mode?: 'start' | 'join';
    group_buy_code?: string;
    selected_card_id?: number;
  }): Promise<CheckoutResult> => {
    if (
      payload.quantity !== 1 ||
      payload.payment_method !== 'balance' ||
      payload.spec_id ||
      payload.selected_card_id ||
      (payload.coupon_code && payload.saleId) ||
      payload.use_promo_balance ||
      Object.keys(payload.custom_inputs ?? {}).length
    )
      throw new Error('INVALID');
    if (payload.group_buy_mode) {
      const id = z.uuid().parse(payload.saleId);
      if (
        id !== requestId(payload.idempotency_key) ||
        (payload.group_buy_mode === 'join' && payload.group_buy_code?.toLowerCase() !== id)
      )
        throw new Error('INVALID');
      const token = session();
      const result = await api(z.object({ id: z.uuid() }), token, `/groups/${id}/join`, {
        method: 'POST',
        body: JSON.stringify({ expectedCents: payload.expectedCents }),
      });
      const row = await api(order, token, `/orders/${result.id}`);
      if (row.sku !== payload.sku) throw new Error('INVALID');
      return { order: record(row) };
    }
    const result = await api(order, session(), '/orders', {
      method: 'POST',
      body: JSON.stringify({
        sku: payload.sku,
        coupon: payload.coupon_code,
        expectedCents: payload.expectedCents,
        requestId: requestId(payload.idempotency_key),
      }),
    });
    return { order: record(result) };
  },
  recoverCheckout: async (proof: {
    idempotency_key: string;
    checkout_secret: string;
  }): Promise<{ found: false } | ({ found: true } & CheckoutResult)> => {
    const data = await api(
      z.object({ order: order.nullable() }),
      session(),
      `/orders/request/${requestId(proof.idempotency_key)}`
    );
    return data.order ? { found: true, order: record(data.order) } : { found: false };
  },
  lookupOrders: async (payload: {
    q?: string;
    password?: string;
    cursor?: number;
    turnstile_token?: string;
  }): Promise<{ orders: Array<OrderRecord | { locked: true }>; next_cursor?: number | null }> => {
    const page = payload.cursor || 1;
    const result = await api(
      z.object({ orders: z.array(order), more: z.boolean() }),
      session(),
      `/orders?q=${encodeURIComponent(payload.q ?? '')}&page=${page}`
    );
    return { orders: result.orders.map(record), next_cursor: result.more ? page + 1 : null };
  },
  getPaymentIntent: async (intentNo: string, viewToken?: string) => {
    const result = await apiRequest<
      | { locked: true }
      | { locked?: false; intent: PaymentIntentInfo; order?: OrderRecord | null; balance?: number }
    >(
      `/api/payments/intents/${encodeURIComponent(intentNo)}`,
      viewToken ? { headers: { 'X-Intent-Token': viewToken } } : undefined
    );
    return result.locked ? null : result;
  },

  checkPaymentIntent: (intentNo: string, viewToken?: string) =>
    apiRequest<{ ok: boolean; status: string; paid_at: string | null }>(
      `/api/payments/intents/${encodeURIComponent(intentNo)}/check`,
      { method: 'POST', headers: viewToken ? { 'X-Intent-Token': viewToken } : undefined }
    ),

  ...(__ACCTHUB_SANDBOX__
    ? {
        simulateSandboxPay: (intentNo: string) =>
          apiRequest<{ ok: boolean; bizType?: string; bizRef?: string }>(
            '/api/payments/sandbox/simulate-pay',
            {
              method: 'POST',
              body: JSON.stringify({ intent_no: intentNo }),
            }
          ),
      }
    : {}),
};
