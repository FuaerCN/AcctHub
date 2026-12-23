import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { commonModalsZhCN } from '../i18n/namespaces/common-modals/zh-CN';
import { hasDeliveredOrder, isOrderAwaitingDelivery } from '../queries/payment.queries';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import { AsyncCashierModal, isCashierDeliveryFailed, shouldNotifyCashierPaid } from './AsyncCashierModal';

const { payment } = vi.hoisted(() => ({ payment: vi.fn() }));
vi.mock('../queries/payment.queries', async (load) => ({
  ...(await load<typeof import('../queries/payment.queries')>()),
  usePaymentIntentQuery: payment,
}));
vi.mock('../i18n/namespaces/common-modals', () => ({
  useCommonModalsI18n: () => commonModalsZhCN,
}));

const basePaidIntent: PaymentIntentInfo = {
  intent_no: 'PAY-SANDBOX-FIXTURE',
  biz_type: 'order',
  provider: 'epay',
  currency: 'CNY',
  amount_cny: 30,
  pay_amount: 30,
  pay_url: '',
  qr_content: '',
  status: 'paid',
  fulfill_status: 'processing',
  expires_at: '2026-11-30T12:00:00Z',
};

function renderCashier(intent: PaymentIntentInfo, order?: Partial<OrderRecord> | null) {
  payment.mockReturnValue({ data: { intent, order: order ?? null } });
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AsyncCashierModal intent={intent} onClose={vi.fn()} onPaid={vi.fn()} />
    </QueryClientProvider>
  );
}

describe('AsyncCashierModal 状态渲染与通知矩阵', () => {
  it('[B51] 收银台分别呈现已付款待交付、交付失败和可领取凭证的订单', () => {
    const pending = { status: 'upstream_pending', delivered_payload: '' } as OrderRecord;
    expect(isOrderAwaitingDelivery(basePaidIntent, pending)).toBe(true);
    const awaitingHtml = renderCashier(basePaidIntent, pending);
    expect(awaitingHtml).toContain(commonModalsZhCN.cshAwaitingDeliveryBanner);
    expect(awaitingHtml).toContain(commonModalsZhCN.cshCheckBtn);
    expect(awaitingHtml).not.toContain(commonModalsZhCN.cshTitlePaid);

    // 支付单 fulfill_status === 'failed' 且订单尚未变更终态时，UI 展示交付失败并提供手动补偿核单入口，不触发 onPaid
    for (const order of [
      { status: 'pending_payment', delivered_payload: '' } as OrderRecord,
      { status: 'paid', delivered_payload: '' } as OrderRecord,
      pending,
      null,
    ]) {
      const failedIntent: PaymentIntentInfo = { ...basePaidIntent, fulfill_status: 'failed' };
      expect(isOrderAwaitingDelivery(failedIntent, order)).toBe(false);
      expect(isCashierDeliveryFailed(failedIntent, order)).toBe(true);
      expect(shouldNotifyCashierPaid(failedIntent, { order }, null)).toBe(false);
      const markup = renderCashier(failedIntent, order);
      expect(markup).toContain(commonModalsZhCN.cshTitleDeliveryFailed);
      expect(markup).toContain(commonModalsZhCN.cshDeliveryFailedBanner);
      expect(markup).toContain(commonModalsZhCN.cshCheckBtn);
      expect(markup).not.toContain(commonModalsZhCN.cshTitlePaid);
    }

    // 覆盖全部终态失败订单状态
    for (const status of [
      'cancelled',
      'closed',
      'expired',
      'failed',
      'fulfillment_failed',
      'refunded',
      'risk_review',
    ]) {
      const terminal = { ...pending, status } as OrderRecord;
      const intent: PaymentIntentInfo = { ...basePaidIntent, fulfill_status: 'done' };
      expect(isOrderAwaitingDelivery(intent, terminal)).toBe(false);
      expect(isCashierDeliveryFailed(intent, terminal)).toBe(true);
      expect(shouldNotifyCashierPaid(intent, { order: terminal }, null)).toBe(false);
      const markup = renderCashier(intent, terminal);
      expect(markup).toContain(commonModalsZhCN.cshTitleDeliveryFailed);
      expect(markup).toContain(commonModalsZhCN.cshDeliveryFailedBanner);
      expect(markup).not.toContain(commonModalsZhCN.cshPaidBanner);
    }

    // 极端理论矛盾态：order.status === 'delivered' 但 fulfill_status === 'failed'，UI 与 onPaid 行为保持一致
    const delivered = { ...pending, status: 'delivered', delivered_payload: 'fixture' } as OrderRecord;
    const conflictIntent: PaymentIntentInfo = { ...basePaidIntent, fulfill_status: 'failed' };
    expect(isCashierDeliveryFailed(conflictIntent, delivered)).toBe(true);
    expect(shouldNotifyCashierPaid(conflictIntent, { order: delivered }, null)).toBe(false);
    const conflictMarkup = renderCashier(conflictIntent, delivered);
    expect(conflictMarkup).toContain(commonModalsZhCN.cshTitleDeliveryFailed);
    expect(conflictMarkup).toContain(commonModalsZhCN.cshDeliveryFailedBanner);
    expect(conflictMarkup).not.toContain(commonModalsZhCN.cshTitlePaid);

    const noCredential = { ...pending, status: 'delivered' } as OrderRecord;
    expect(hasDeliveredOrder(noCredential)).toBe(false);
    expect(hasDeliveredOrder({ ...noCredential, delivered_payload: 'fixture', locked: true })).toBe(false);
    expect(hasDeliveredOrder(delivered)).toBe(true);
    expect(isOrderAwaitingDelivery(basePaidIntent, delivered)).toBe(false);
    expect(shouldNotifyCashierPaid(basePaidIntent, { order: delivered }, null)).toBe(true);
    expect(shouldNotifyCashierPaid(basePaidIntent, { order: delivered }, basePaidIntent.intent_no)).toBe(
      false
    );
    expect(renderCashier(basePaidIntent, delivered)).toContain(commonModalsZhCN.cshTitlePaid);

    const pendingUnsafe: PaymentIntentInfo = {
      ...basePaidIntent,
      status: 'pending',
      pay_url: 'javascript:alert(1)',
    };
    const unsafeHtml = renderCashier(pendingUnsafe, pending);
    expect(unsafeHtml).toContain('<dialog');
    expect(unsafeHtml).toContain('acct-dialog');
    expect(unsafeHtml).not.toContain('javascript:alert(1)');

    const safePayHtml = renderCashier(
      { ...basePaidIntent, status: 'pending', pay_url: 'https://pay.example.com/1' },
      pending
    );
    expect(safePayHtml).toContain('href="https://pay.example.com/1"');
  });

  it('覆盖 wallet_recharge 与 agent_upgrade 入账中、入账失败拦截及入账完成触发 onPaid，以及拼团/人工单交接完成触发 onPaid', () => {
    for (const bizType of ['wallet_recharge', 'agent_upgrade'] as const) {
      const processing: PaymentIntentInfo = {
        ...basePaidIntent,
        biz_type: bizType,
        status: 'paid',
        fulfill_status: 'processing',
      };
      expect(shouldNotifyCashierPaid(processing, { balance: 100 }, null)).toBe(false);
      const processingMarkup = renderCashier(processing);
      expect(processingMarkup).toContain(commonModalsZhCN.cshTitleAwaitingCredit);
      expect(processingMarkup).toContain(commonModalsZhCN.cshAwaitingCreditBanner);

      const failed: PaymentIntentInfo = { ...processing, fulfill_status: 'failed' };
      expect(isCashierDeliveryFailed(failed, null)).toBe(true);
      expect(shouldNotifyCashierPaid(failed, { balance: 100 }, null)).toBe(false);
      const failedMarkup = renderCashier(failed);
      expect(failedMarkup).toContain(commonModalsZhCN.cshTitleDeliveryFailed);

      const done: PaymentIntentInfo = { ...processing, fulfill_status: 'done' };
      expect(shouldNotifyCashierPaid(done, { balance: 180 }, null)).toBe(true);
      expect(shouldNotifyCashierPaid(done, { balance: 180 }, done.intent_no)).toBe(false);
      const doneMarkup = renderCashier(done);
      expect(doneMarkup).toContain(commonModalsZhCN.cshTitlePaid);
      expect(doneMarkup).toContain(commonModalsZhCN.cshPaidBanner);
    }

    const doneOrderIntent: PaymentIntentInfo = {
      ...basePaidIntent,
      biz_type: 'order',
      status: 'paid',
      fulfill_status: 'done',
    };
    for (const handoffStatus of ['grouping', 'paid', 'awaiting_agent_funding'] as const) {
      const handoffOrder = { status: handoffStatus, delivered_payload: '' } as OrderRecord;
      expect(shouldNotifyCashierPaid(doneOrderIntent, { order: handoffOrder }, null)).toBe(true);
    }
    expect(shouldNotifyCashierPaid(doneOrderIntent, { locked: true, order: null }, null)).toBe(false);
  });
});
