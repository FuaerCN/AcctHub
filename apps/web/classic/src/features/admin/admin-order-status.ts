import type { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import type { useCommerceI18n } from '../../i18n/namespaces/commerce';
import type { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import type { useSaasI18n } from '../../i18n/namespaces/saas';

/** 判断人工发货请求完成时是否仍指向当前激活的订单，防止慢请求收尾误清切换后的新目标表单 */
export function shouldClearCompletedManualTarget(
  currentOrderNo: string | null,
  completedOrderNo: string
): boolean {
  return currentOrderNo !== null && currentOrderNo === completedOrderNo;
}

/** 计算服务端分页钳位后的安全页码：当末页记录被审批/删除导致总页数缩减时自动回退至有效末页 */
export function resolveClampedServerPage(params: {
  page: number;
  totalPages: number;
  hasResolvedData: boolean;
  isLoading: boolean;
}): number {
  const { page, totalPages, hasResolvedData, isLoading } = params;
  if (isLoading || !hasResolvedData) return page;
  const safeMax = Math.max(1, totalPages);
  return Math.min(page, safeMax);
}

/** 映射总控订单表格状态徽标的本地化文案与主题色 */
export function resolveAdminOrderStatusMeta(
  status: string,
  dicts: {
    ac: ReturnType<typeof useAdminCoreI18n>;
    cm: ReturnType<typeof useCommerceI18n>;
    rf: ReturnType<typeof useRiskControlI18n>;
    ss: ReturnType<typeof useSaasI18n>;
  }
): { label: string; bg: string; color: string } {
  const { ac, cm, rf, ss } = dicts;
  const bg =
    status === 'refunded' || status === 'fulfillment_failed' || status === 'risk_review'
      ? 'var(--danger-soft)'
      : status === 'upstream_pending' || status === 'awaiting_agent_funding' || status === 'pending_payment'
        ? 'var(--warning-soft)'
        : status === 'grouping'
          ? 'var(--accent-soft)'
          : 'var(--success-soft)';
  const color =
    status === 'refunded' || status === 'fulfillment_failed' || status === 'risk_review'
      ? 'var(--danger)'
      : status === 'upstream_pending' || status === 'awaiting_agent_funding' || status === 'pending_payment'
        ? 'var(--warning)'
        : status === 'grouping'
          ? 'var(--accent)'
          : 'var(--success)';

  const label =
    status === 'risk_review'
      ? rf.ordStatusRiskReview
      : status === 'refunded'
        ? ac.ovStatusRefunded
        : status === 'delivered'
          ? ac.ordStatusDelivered
          : status === 'upstream_pending'
            ? ac.ordStatusDispatching
            : status === 'awaiting_agent_funding'
              ? ss.payAwaitingFundingBadge
              : status === 'grouping'
                ? cm.statusGrouping
                : status === 'pending_payment'
                  ? rf.ordFilterPendingPay
                  : status === 'paid'
                    ? rf.ordFilterPaid
                    : status === 'fulfillment_failed'
                      ? ac.ordStatusException
                      : ac.ordStatusProcessing;

  return { label, bg, color };
}
