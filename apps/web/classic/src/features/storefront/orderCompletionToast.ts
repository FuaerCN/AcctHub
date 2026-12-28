import { fmt } from '../../i18n';
import type { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { toast } from '../../lib/toast';
import type { OrderRecord } from '../../types';

const ACTIVE_POST_PAY_DELIVERY_STATUSES = new Set([
  'paid',
  'processing',
  'upstream_pending',
  'grouping',
  'awaiting_agent_funding',
]);

/** 统一在订单支付/交付后推送全局气泡提示，并附带「我的订单」或「查单」快捷入口 */
export function notifyOrderCompletionToast(
  order: OrderRecord,
  opts: {
    isSignedIn: boolean;
    sf: ReturnType<typeof useStorefrontI18n>;
  }
) {
  const { isSignedIn, sf } = opts;
  const orderNo = order.public_order_no || order.order_no;
  const action = {
    label: isSignedIn ? sf.checkoutViewMyOrders : sf.checkoutViewLookup,
    to: isSignedIn ? '/account/orders' : '/orders',
  };

  if (order.status === 'delivered') {
    const md = order.mail_delivery;
    if (md?.status === 'sent') {
      toast.success(fmt(sf.checkoutMailDeliveredToast, { orderNo, email: order.contact_email }), {
        durationMs: 6500,
        action,
      });
      return;
    }
    if (md?.status === 'pending') {
      toast.success(fmt(sf.checkoutMailQueuedToast, { orderNo, email: order.contact_email }), {
        durationMs: 6500,
        action,
      });
      return;
    }
    toast.success(fmt(sf.checkoutDoneNoMailToast, { orderNo }), { durationMs: 5500, action });
    if (md?.status === 'disabled') {
      toast.warning(sf.mailStatusDisabled, { durationMs: 6500, action });
    }
    return;
  }

  if (ACTIVE_POST_PAY_DELIVERY_STATUSES.has(order.status)) {
    toast.info(fmt(sf.checkoutProcessingToast, { orderNo }), { durationMs: 6000, action });
    return;
  }

  toast.warning(`${orderNo} · ${sf.checkoutOrderProgress}`, { durationMs: 6000, action });
}
