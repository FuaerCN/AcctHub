import { journey } from '../../../JourneyText';
import { useI18n } from '../i18n';
import { useAccountI18n } from '../i18n/namespaces/account';
import type { OrderRecord } from '../types';
import { dictionary } from './commerce-copy';
export function OrderStatus({ order }: { order: OrderRecord }) {
  const acc = useAccountI18n();
  const { locale } = useI18n();
  switch (order.status) {
    case 'pending_payment':
      return acc.statusPendingPayment;
    case 'paid':
    case 'upstream_pending':
      return acc.statusAwaitingDelivery;
    case 'closed':
    case 'expired':
      return acc.statusOrderClosed;
    case 'failed':
    case 'fulfill_failed':
    case 'fulfillment_failed':
      return acc.statusDeliveryFailed;
    case 'refunded':
      return order.payment_method && order.payment_method !== 'balance'
        ? journey(locale)('requested')
        : acc.statusRefunded;
    case 'revoked':
      return dictionary[locale].revoked;
    case 'risk_review':
      return acc.statusRiskReview;
    case 'grouping':
      return acc.statusGrouping;
    case 'delivered':
      return acc.statusDelivered;
    default:
      return acc.statusProcessing;
  }
}
