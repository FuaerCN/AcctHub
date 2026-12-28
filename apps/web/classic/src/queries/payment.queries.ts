import { useQuery } from '@tanstack/react-query';
import { ordersApi } from '../api/orders.api';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import { queryKeys } from './query-keys';

export type PaymentIntentQueryData = {
  locked?: boolean;
  intent?: PaymentIntentInfo;
  order?: OrderRecord | null;
  balance?: number;
} | null;

/** 钱包充值或代理开户/升级已收款但账本尚未完成入账（排除明确失败终态，避免死循环轮询） */
export function isWalletRechargeAwaitingCredit(intent: PaymentIntentInfo) {
  return (
    (intent.biz_type === 'wallet_recharge' || intent.biz_type === 'agent_upgrade') &&
    intent.status === 'paid' &&
    intent.fulfill_status !== 'done' &&
    intent.fulfill_status !== 'failed'
  );
}

export function hasDeliveredOrder(order?: OrderRecord | null): boolean {
  return Boolean(order?.status === 'delivered' && order.delivered_payload && !order.locked);
}

export function hasTerminalOrderFailure(order?: OrderRecord | null): boolean {
  return [
    'cancelled',
    'closed',
    'expired',
    'failed',
    'fulfillment_failed',
    'refunding',
    'refunded',
    'risk_review',
  ].includes(order?.status ?? '');
}

/** 订单支付单已完成同步履约交接且进入非即时出卡的合法后续业务态（拼团待满员、人工待发货、分站直收待补底价） */
export function hasSettledPostPayOrderHandoff(
  intent: PaymentIntentInfo,
  order?: OrderRecord | null
): boolean {
  return Boolean(
    intent.biz_type === 'order' &&
      intent.status === 'paid' &&
      intent.fulfill_status === 'done' &&
      order &&
      !order.locked &&
      (order.status === 'delivered' ||
        order.status === 'grouping' ||
        order.status === 'paid' ||
        order.status === 'awaiting_agent_funding')
  );
}

export function isOrderAwaitingDelivery(intent: PaymentIntentInfo, order?: OrderRecord | null) {
  return (
    intent.biz_type === 'order' &&
    intent.status === 'paid' &&
    intent.fulfill_status !== 'failed' &&
    !order?.locked &&
    !hasDeliveredOrder(order) &&
    !hasSettledPostPayOrderHandoff(intent, order) &&
    !hasTerminalOrderFailure(order)
  );
}

/** 计算支付单轮询间隔：发生错误、凭据锁定或进入业务终态/交接态时立即停止轮询 */
export function resolvePaymentPollInterval(
  status: 'pending' | 'error' | 'success',
  data: PaymentIntentQueryData | undefined
): number | false {
  if (status === 'error' || !data || data.locked) {
    return false;
  }
  const intent = data.intent;
  if (!intent) return false;
  if (intent.biz_type === 'order' && hasTerminalOrderFailure(data.order)) {
    return false;
  }
  return intent.status === 'pending' ||
    isWalletRechargeAwaitingCredit(intent) ||
    isOrderAwaitingDelivery(intent, data.order)
    ? 3000
    : false;
}

export function usePaymentIntentQuery(initial: PaymentIntentInfo | null, guestToken?: string) {
  return useQuery({
    queryKey: guestToken
      ? ['guest-payment', initial?.intent_no]
      : queryKeys.paymentIntent(initial?.intent_no, initial?.view_token),
    ...(guestToken ? { gcTime: 0 } : {}),
    enabled: !!initial,
    queryFn: () => ordersApi.getPaymentIntent(initial?.intent_no ?? '', initial?.view_token, guestToken),
    refetchInterval: (query) => resolvePaymentPollInterval(query.state.status, query.state.data),
    refetchIntervalInBackground: false,
  });
}
