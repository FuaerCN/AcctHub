import { describe, expect, it } from 'vitest';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import {
  hasDeliveredOrder,
  hasSettledPostPayOrderHandoff,
  hasTerminalOrderFailure,
  isOrderAwaitingDelivery,
  isWalletRechargeAwaitingCredit,
  resolvePaymentPollInterval,
} from './payment.queries';

const baseIntent: PaymentIntentInfo = {
  intent_no: 'PAY202611300001',
  biz_type: 'order',
  provider: 'epay',
  currency: 'CNY',
  amount_cny: 49,
  pay_amount: 49,
  pay_url: 'https://pay.example.com/checkout',
  qr_content: '',
  status: 'pending',
  fulfill_status: 'pending',
  expires_at: '2026-11-30T12:00:00Z',
};

describe('payment.queries 轮询与终态判定', () => {
  it('hasTerminalOrderFailure 将 cancelled、risk_review 与其他终态视为不可继续自动交付状态', () => {
    for (const status of [
      'cancelled',
      'closed',
      'expired',
      'failed',
      'fulfillment_failed',
      'refunding',
      'refunded',
      'risk_review',
    ]) {
      expect(hasTerminalOrderFailure({ status } as OrderRecord)).toBe(true);
    }
    for (const status of ['pending_payment', 'paid', 'upstream_pending', 'grouping', 'delivered']) {
      expect(hasTerminalOrderFailure({ status } as OrderRecord)).toBe(false);
    }
  });

  it('订单处于 risk_review/cancelled 或支付单 fulfill_status 为 failed 时停止判定为等待自动交付', () => {
    const paidIntent: PaymentIntentInfo = { ...baseIntent, status: 'paid', fulfill_status: 'pending' };
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'risk_review' } as OrderRecord)).toBe(false);
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'cancelled' } as OrderRecord)).toBe(false);
    expect(isOrderAwaitingDelivery(paidIntent, { status: 'upstream_pending' } as OrderRecord)).toBe(true);

    const failedFulfillIntent: PaymentIntentInfo = {
      ...baseIntent,
      status: 'paid',
      fulfill_status: 'failed',
    };
    for (const order of [
      { status: 'pending_payment' } as OrderRecord,
      { status: 'paid' } as OrderRecord,
      { status: 'upstream_pending' } as OrderRecord,
      null,
    ]) {
      expect(isOrderAwaitingDelivery(failedFulfillIntent, order)).toBe(false);
      expect(
        resolvePaymentPollInterval('success', {
          intent: failedFulfillIntent,
          order,
        })
      ).toBe(false);
    }
  });

  it('resolvePaymentPollInterval 在接口错误、locked: true 或返回 null 时立即停止轮询', () => {
    expect(
      resolvePaymentPollInterval('error', {
        intent: baseIntent,
        order: null,
      })
    ).toBe(false);

    expect(
      resolvePaymentPollInterval('success', {
        locked: true,
        intent: baseIntent,
        order: null,
      })
    ).toBe(false);
    expect(resolvePaymentPollInterval('success', null)).toBe(false);
    expect(resolvePaymentPollInterval('pending', undefined)).toBe(false);
  });

  it('覆盖 wallet_recharge 与 agent_upgrade 入账中继续轮询、入账完成或失败立即停轮询', () => {
    expect(
      resolvePaymentPollInterval('success', {
        intent: baseIntent,
        order: null,
      })
    ).toBe(3000);

    for (const bizType of ['wallet_recharge', 'agent_upgrade'] as const) {
      const processingIntent: PaymentIntentInfo = {
        ...baseIntent,
        biz_type: bizType,
        status: 'paid',
        fulfill_status: 'processing',
      };
      expect(isWalletRechargeAwaitingCredit(processingIntent)).toBe(true);
      expect(resolvePaymentPollInterval('success', { intent: processingIntent })).toBe(3000);

      const doneIntent: PaymentIntentInfo = { ...processingIntent, fulfill_status: 'done' };
      expect(isWalletRechargeAwaitingCredit(doneIntent)).toBe(false);
      expect(resolvePaymentPollInterval('success', { intent: doneIntent })).toBe(false);

      const failedIntent: PaymentIntentInfo = { ...processingIntent, fulfill_status: 'failed' };
      expect(isWalletRechargeAwaitingCredit(failedIntent)).toBe(false);
      expect(resolvePaymentPollInterval('success', { intent: failedIntent })).toBe(false);
    }
  });

  it('覆盖拼团 grouping、人工发货 paid 与直收待补款 awaiting_agent_funding 在同步履约完成后优雅停止轮询', () => {
    const orderPaidProcessing: PaymentIntentInfo = {
      ...baseIntent,
      biz_type: 'order',
      status: 'paid',
      fulfill_status: 'processing',
    };
    const orderPaidDone: PaymentIntentInfo = {
      ...orderPaidProcessing,
      fulfill_status: 'done',
    };

    // 同步履约尚未完成（processing）时，status=paid 仍继续轮询等待自动发卡
    expect(isOrderAwaitingDelivery(orderPaidProcessing, { status: 'paid' } as OrderRecord)).toBe(true);
    expect(
      resolvePaymentPollInterval('success', {
        intent: orderPaidProcessing,
        order: { status: 'paid' } as OrderRecord,
      })
    ).toBe(3000);

    // 同步履约已完成（fulfill_status=done）且进入 grouping / paid（人工单） / awaiting_agent_funding 交接态时立即停轮询
    for (const handoffStatus of ['grouping', 'paid', 'awaiting_agent_funding'] as const) {
      const handoffOrder = { status: handoffStatus, delivered_payload: '' } as OrderRecord;
      expect(hasSettledPostPayOrderHandoff(orderPaidDone, handoffOrder)).toBe(true);
      expect(isOrderAwaitingDelivery(orderPaidDone, handoffOrder)).toBe(false);
      expect(
        resolvePaymentPollInterval('success', {
          intent: orderPaidDone,
          order: handoffOrder,
        })
      ).toBe(false);
    }

    // 上游异步直采单（upstream_pending）即便支付单 fulfill_status=done 仍保持轮询直至上游出卡或失败
    const upstreamPendingOrder = { status: 'upstream_pending', delivered_payload: '' } as OrderRecord;
    expect(hasSettledPostPayOrderHandoff(orderPaidDone, upstreamPendingOrder)).toBe(false);
    expect(isOrderAwaitingDelivery(orderPaidDone, upstreamPendingOrder)).toBe(true);
    expect(
      resolvePaymentPollInterval('success', {
        intent: orderPaidDone,
        order: upstreamPendingOrder,
      })
    ).toBe(3000);

    // 订单交付成功后停止轮询
    const deliveredOrder = { status: 'delivered', delivered_payload: 'CARD-1234' } as OrderRecord;
    expect(hasDeliveredOrder(deliveredOrder)).toBe(true);
    expect(
      resolvePaymentPollInterval('success', {
        intent: orderPaidDone,
        order: deliveredOrder,
      })
    ).toBe(false);
  });
});
