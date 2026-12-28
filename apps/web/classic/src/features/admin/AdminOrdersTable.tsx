/**
 * 总控后台商品订单列表表格与行级操作区（详情抽屉、人工发货、异常跳上游、重发邮件与退款）
 */

import { Eye } from 'lucide-react';
import { fmt } from '../../i18n';
import type { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import type { useCommerceI18n } from '../../i18n/namespaces/commerce';
import { orderMailStatusText, type useMailI18n } from '../../i18n/namespaces/mail';
import type { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import type { useSaasI18n } from '../../i18n/namespaces/saas';
import type { AdminOrderRow } from './admin.types';
import { resolveAdminOrderStatusMeta } from './admin-order-status';

interface AdminOrdersTableProps {
  orders: AdminOrderRow[];
  isSuperAdmin: boolean;
  submittingDelivery: boolean;
  resendingOrderNo: string | null;
  refundLoadingOrderNo: string | null;
  dicts: {
    ac: ReturnType<typeof useAdminCoreI18n>;
    cm: ReturnType<typeof useCommerceI18n>;
    mt: ReturnType<typeof useMailI18n>;
    rf: ReturnType<typeof useRiskControlI18n>;
    ss: ReturnType<typeof useSaasI18n>;
  };
  onEditProductById?: (productId: number) => void;
  onOpenDetail: (orderNo: string) => void;
  onOpenManualDelivery: (orderNo: string) => void;
  onJumpToUpstreams: () => void;
  onResendEmail: (orderNo: string) => void;
  onOpenRefund: (orderNo: string) => void;
}

export function AdminOrdersTable({
  orders,
  isSuperAdmin,
  submittingDelivery,
  resendingOrderNo,
  refundLoadingOrderNo,
  dicts,
  onEditProductById,
  onOpenDetail,
  onOpenManualDelivery,
  onJumpToUpstreams,
  onResendEmail,
  onOpenRefund,
}: AdminOrdersTableProps) {
  const { ac, cm, mt, rf, ss } = dicts;

  return (
    <table className="w-full text-xs text-left">
      <thead>
        <tr className="border-b" style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}>
          <th className="py-2 pr-4">{ac.ordColNo}</th>
          <th className="py-2 pr-4">{ac.ordColProd}</th>
          <th className="py-2 pr-4">{ac.ordColEmail}</th>
          <th className="py-2 pr-4">{ac.ordColSourceStatus}</th>
          <th className="py-2 pr-4">{ac.ordColPaidProfit}</th>
          <th className="py-2 text-right">{ac.ordColActions}</th>
        </tr>
      </thead>
      <tbody>
        {orders.map((o) => {
          const netProfit =
            Number(o.total_amount) - Number(o.commission_amount || 0) - Number(o.upstream_cost_total || 0);
          const statusMeta = resolveAdminOrderStatusMeta(o.status, { ac, cm, rf, ss });
          const pid = o.product_id;

          return (
            <tr
              key={o.order_no}
              className="border-b last:border-b-0"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <td className="py-2.5 pr-4 font-mono-num">{o.public_order_no || o.order_no}</td>
              <td className="py-2.5 pr-4">
                {pid && onEditProductById ? (
                  <button
                    type="button"
                    onClick={() => onEditProductById(pid)}
                    className="font-medium text-left hover:underline cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    {o.product_title}
                  </button>
                ) : (
                  <div className="font-medium">{o.product_title}</div>
                )}
                <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                  {o.spec_name} × {o.quantity}
                </div>
              </td>
              <td className="py-2.5 pr-4">{o.contact_email}</td>
              <td className="py-2.5 pr-4">
                <div className="font-mono-num text-[11px]">
                  {o.tenant_slug ? `@${o.tenant_slug} (${o.channel})` : ac.ordDirectCustomer}
                </div>
                <div className="flex items-center gap-1 flex-wrap mt-0.5">
                  <span
                    className="inline-block text-[10px] px-2 py-0.5 rounded-full font-medium"
                    style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
                  >
                    {statusMeta.label}
                  </span>
                  {o.fulfillment_source === 'upstream' && (
                    <span
                      className="inline-block text-[10px] px-1.5 py-0.5 rounded font-mono-num"
                      style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                      title={
                        o.upstream_order_no
                          ? fmt(ac.ordUpOrderTitle, { orderNo: o.upstream_order_no })
                          : ac.ordUpRealtimeTitle
                      }
                    >
                      {fmt(ac.ordUpSourceBadge, {
                        name: o.upstream_source_name || ac.ordUpDirectName,
                      })}
                    </span>
                  )}
                </div>
                {o.upstream_order_no && (
                  <div
                    className="text-[10px] font-mono-num mt-0.5 truncate max-w-[170px]"
                    style={{ color: 'var(--ink-muted)' }}
                    title={o.upstream_order_no}
                  >
                    {fmt(ac.ordUpOrderNo, { orderNo: o.upstream_order_no })}
                  </div>
                )}
              </td>
              <td className="py-2.5 pr-4 font-mono-num">
                <div className="font-semibold">¥{Number(o.total_amount).toFixed(2)}</div>
                <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                  {fmt(ac.ordCommission, { amount: Number(o.commission_amount || 0).toFixed(2) })}
                  {o.fulfillment_source === 'upstream' &&
                    Number(o.upstream_cost_total || 0) > 0 &&
                    fmt(ac.ordCost, { amount: Number(o.upstream_cost_total).toFixed(2) })}
                </div>
                {o.fulfillment_source === 'upstream' && (
                  <div
                    className="text-[10.5px] font-semibold"
                    style={{ color: netProfit >= 0 ? 'var(--success)' : 'var(--danger)' }}
                  >
                    {fmt(ac.ordNetProfit, { amount: netProfit.toFixed(2) })}
                  </div>
                )}
              </td>
              <td className="py-2.5 text-right whitespace-nowrap space-x-1.5">
                <button
                  type="button"
                  onClick={() => onOpenDetail(o.order_no)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer"
                  style={{
                    borderColor: 'var(--accent)',
                    color: 'var(--accent)',
                    backgroundColor: 'var(--accent-soft)',
                  }}
                >
                  <Eye className="w-3 h-3" />
                  {rf.ordDetailBtn}
                </button>
                {o.status === 'delivered' && o.public_order_no && (
                  <span className="text-[11px]">
                    {mt.orderMailLabel} · {orderMailStatusText(mt, o.mail_status)}
                  </span>
                )}
                {o.status === 'paid' && isSuperAdmin && (
                  <button
                    type="button"
                    disabled={submittingDelivery}
                    className="acct-btn"
                    onClick={() => onOpenManualDelivery(o.order_no)}
                  >
                    {mt.manualDeliveryLabel}
                  </button>
                )}
                {(o.status === 'upstream_pending' || o.status === 'fulfillment_failed') && isSuperAdmin && (
                  <button
                    type="button"
                    onClick={onJumpToUpstreams}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
                  >
                    {ac.ordHandleExcBtn}
                  </button>
                )}
                {!['refunded', 'revoked'].includes(o.status) ? (
                  <>
                    {o.status === 'delivered' && o.public_order_no && (
                      <button
                        type="button"
                        disabled={resendingOrderNo === o.order_no}
                        onClick={() => onResendEmail(o.order_no)}
                        className="px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-50"
                        style={{ borderColor: 'var(--border-strong)', color: 'var(--ink-primary)' }}
                      >
                        {ac.ordResendBtn}
                      </button>
                    )}
                    {['paid', 'delivered', 'fulfillment_failed'].includes(o.status) && (
                      <button
                        type="button"
                        disabled={refundLoadingOrderNo === o.order_no}
                        onClick={() => onOpenRefund(o.order_no)}
                        className="px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer"
                        style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                      >
                        {ac.ordRefundBtn}
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={refundLoadingOrderNo === o.order_no}
                    onClick={() => onOpenRefund(o.order_no)}
                    className="px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer"
                    style={{ color: 'var(--ink-muted)' }}
                  >
                    {ac.ordRefundBtn}
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
