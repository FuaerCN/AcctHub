import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './env';

const {
  drainMailOutboxMock,
  recoverPendingAffiliateRewardsMock,
  recoverImmediateOrderAbortsMock,
  recoverExpiredBalanceOrdersMock,
  runScheduledRefundReconciliationMock,
  runScheduledPaymentMaintenanceMock,
  runScheduledUpstreamSyncMock,
  runScheduledUpstreamOrderPollMock,
  runScheduledFinanceSentinelMock,
  runScheduledGroupBuyMaintenanceMock,
  runScheduledRenewalRemindersMock,
  loggerErrorMock,
} = vi.hoisted(() => ({
  drainMailOutboxMock: vi.fn(async () => {
    throw new Error('simulated_mail_outbox_crash');
  }),
  recoverPendingAffiliateRewardsMock: vi.fn(async () => 0),
  recoverImmediateOrderAbortsMock: vi.fn(async () => 0),
  recoverExpiredBalanceOrdersMock: vi.fn(async () => 0),
  runScheduledRefundReconciliationMock: vi.fn(async () => undefined),
  runScheduledPaymentMaintenanceMock: vi.fn(async () => undefined),
  runScheduledUpstreamSyncMock: vi.fn(async () => undefined),
  runScheduledUpstreamOrderPollMock: vi.fn(async () => undefined),
  runScheduledFinanceSentinelMock: vi.fn(async () => undefined),
  runScheduledGroupBuyMaintenanceMock: vi.fn(async () => undefined),
  runScheduledRenewalRemindersMock: vi.fn(async () => undefined),
  loggerErrorMock: vi.fn(),
}));

vi.mock('./infra/mail.outbox', () => ({
  drainMailOutbox: drainMailOutboxMock,
}));
vi.mock('./domains/account/affiliate.service', () => ({
  recoverPendingAffiliateRewards: recoverPendingAffiliateRewardsMock,
}));
vi.mock('./domains/orders/orders.wallet.repo', () => ({
  recoverImmediateOrderAborts: recoverImmediateOrderAbortsMock,
}));
vi.mock('./domains/orders/orders.balance-recovery.service', () => ({
  recoverExpiredBalanceOrders: recoverExpiredBalanceOrdersMock,
}));
vi.mock('./domains/refund/refund.service', () => ({
  runScheduledRefundReconciliation: runScheduledRefundReconciliationMock,
}));
vi.mock('./domains/payment/payment.service', () => ({
  runScheduledPaymentMaintenance: runScheduledPaymentMaintenanceMock,
}));
vi.mock('./domains/upstream/upstream.sync.service', () => ({
  runScheduledUpstreamSync: runScheduledUpstreamSyncMock,
}));
vi.mock('./domains/upstream/upstream.fulfillment.service', () => ({
  runScheduledUpstreamOrderPoll: runScheduledUpstreamOrderPollMock,
}));
vi.mock('./domains/risk/risk.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./domains/risk/risk.service')>();
  return {
    ...actual,
    runScheduledFinanceSentinel: runScheduledFinanceSentinelMock,
  };
});
vi.mock('./domains/commerce/group-buy.service', () => ({
  runScheduledGroupBuyMaintenance: runScheduledGroupBuyMaintenanceMock,
}));
vi.mock('./domains/commerce/renewal.service', () => ({
  runScheduledRenewalReminders: runScheduledRenewalRemindersMock,
}));
vi.mock('./infra/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./infra/logger')>();
  return {
    ...actual,
    logger: {
      ...actual.logger,
      error: loggerErrorMock,
    },
  };
});

import workerEntry, { runIsolatedScheduledTask } from './index';

describe('worker scheduled task isolation', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('runIsolatedScheduledTask catches errors and logs without rethrowing', async () => {
    await expect(
      runIsolatedScheduledTask('failing_task', async () => {
        throw new Error('boom');
      })
    ).resolves.toBeUndefined();

    expect(loggerErrorMock).toHaveBeenCalledWith(
      'scheduled_task_failed',
      expect.objectContaining({ task: 'failing_task', error: 'boom' })
    );
  });

  it('continues executing downstream scheduled tasks when an earlier task throws', async () => {
    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {
        // 测试替身无需透传异常
      },
    } as unknown as ExecutionContext;

    const env = {
      DB: {} as D1Database,
    } as Env;

    await workerEntry.scheduled({} as ScheduledController, env, ctx);
    await Promise.all(pending);

    expect(drainMailOutboxMock).toHaveBeenCalledTimes(1);
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'scheduled_task_failed',
      expect.objectContaining({
        task: 'drain_mail_outbox',
        error: 'simulated_mail_outbox_crash',
      })
    );
    expect(recoverPendingAffiliateRewardsMock).toHaveBeenCalledTimes(1);
    expect(recoverImmediateOrderAbortsMock).toHaveBeenCalledTimes(1);
    expect(recoverExpiredBalanceOrdersMock).toHaveBeenCalledTimes(1);
    expect(runScheduledRefundReconciliationMock).toHaveBeenCalledTimes(1);
    expect(runScheduledPaymentMaintenanceMock).toHaveBeenCalledTimes(1);
    expect(runScheduledUpstreamSyncMock).toHaveBeenCalledTimes(1);
    expect(runScheduledUpstreamOrderPollMock).toHaveBeenCalledTimes(1);
    expect(runScheduledFinanceSentinelMock).toHaveBeenCalledTimes(1);
    expect(runScheduledGroupBuyMaintenanceMock).toHaveBeenCalledTimes(1);
    expect(runScheduledRenewalRemindersMock).toHaveBeenCalledTimes(1);
  });
});
