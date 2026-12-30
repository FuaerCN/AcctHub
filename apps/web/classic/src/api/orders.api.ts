import { z } from 'zod';
import type { FormAnswers } from '../../../../../packages/contracts/forms';
import { type Order, order } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { inspectPayment, resumeCheckout, startCheckout } from './direct-payment';
import { getAuthToken } from './http';
import { yuan } from './platform';
import { buyChoice } from './selection';
/**
 * 下单、查单与异步收银台支付（Orders & Payments）领域 API 客户端
 */

import type { OrderRecord, PaymentIntentInfo } from '../types';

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
    sku: row.sku,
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
    collector?: string;
    acceptStandby?: true;
    saleId?: string;
    expectedCents: string;
    product_id: number;
    instant?: boolean;
    spec_id?: string;
    quantity: number;
    contact_email: string;
    query_password?: string;
    payment_method: string;
    coupon_code?: string;
    promoCents?: string;
    walletCents?: string;
    custom_inputs?: Record<string, string>;
    form?: FormAnswers;
    idempotency_key?: string;
    checkout_secret?: string;
    turnstile_token?: string;
    access_code?: string;
    group_buy_mode?: 'start' | 'join';
    group_buy_code?: string;
    selected_card_id?: number;
  }): Promise<CheckoutResult> => {
    if (payload.collector && payload.payment_method === 'balance') throw new Error('FORBIDDEN');
    if (payload.selected_card_id) {
      if (
        payload.quantity !== 1 ||
        payload.payment_method !== 'balance' ||
        payload.group_buy_mode ||
        payload.form ||
        payload.coupon_code ||
        payload.promoCents ||
        payload.walletCents ||
        Object.keys(payload.custom_inputs ?? {}).length
      )
        throw new Error('INVALID');
      const row = await buyChoice(
        session(),
        payload.sku,
        payload.selected_card_id,
        payload.expectedCents,
        requestId(payload.idempotency_key)
      );
      return { order: record(row) };
    }

    if (
      payload.quantity !== 1 ||
      (payload.form && payload.group_buy_mode) ||
      (payload.payment_method !== 'balance' && !!payload.group_buy_mode) ||
      payload.spec_id ||
      (payload.coupon_code && payload.saleId) ||
      (payload.group_buy_mode && (payload.promoCents || payload.walletCents)) ||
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
    if (payload.payment_method !== 'balance') {
      const pending = await startCheckout(
        session(),
        {
          sku: payload.sku,
          collector: payload.collector,
          acceptStandby: payload.acceptStandby,
          instant: payload.instant,
          form: payload.form,
          coupon: payload.coupon_code,
          promoCents: payload.promoCents,
          expectedCents: payload.expectedCents,
          requestId: requestId(payload.idempotency_key),
        },
        payload.payment_method,
        payload.walletCents
      );

      return pending;
    }
    const result = await api(order, session(), '/orders', {
      method: 'POST',
      body: JSON.stringify({
        sku: payload.sku,
        instant: payload.instant,
        form: payload.form,
        coupon: payload.coupon_code,
        promoCents: payload.promoCents,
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
    if (data.order) return { found: true, order: record(data.order) };
    const intent = await resumeCheckout(session(), requestId(proof.idempotency_key));
    return intent ? { found: true, ...intent } : { found: false };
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
  getPaymentIntent: async (
    intentNo: string,
    _viewToken?: string,
    token = session()
  ): Promise<{ intent: PaymentIntentInfo; locked?: false; order?: OrderRecord | null; balance?: number }> => {
    const { intent, orderId } = await inspectPayment(token, intentNo);
    return { intent, order: orderId ? record(await api(order, token, `/orders/${orderId}`)) : null };
  },
  checkPaymentIntent: async (intentNo: string, receiptId?: string, token = session()) => {
    const { intent } = await inspectPayment(token, intentNo, receiptId);
    return { ok: true, status: intent.status, paid_at: intent.paid_at ?? null };
  },
};
