import { consign } from '../../api/branch-content';
/**
 * 代理分站独立订单检索 & 本店注册会员列表面板（带本地化状态徽标、直收补扣底价结算与服务端分页）
 */

import { Loader2, Search, Users } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { PaginationBar } from '../../components/ui/PaginationBar';
import { useAccountI18n } from '../../i18n/namespaces/account';
import { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import { useCommerceI18n } from '../../i18n/namespaces/commerce';
import { orderMailStatusText, useMailI18n } from '../../i18n/namespaces/mail';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { useSaasI18n } from '../../i18n/namespaces/saas';
import { toast } from '../../lib/toast';
import {
  useAgentStoreMembersQuery,
  useAgentStoreOrdersQuery,
  useResendAgentOrderEmailMutation,
  useRetryAgentOrderFundingMutation,
} from '../../queries/agent-ops.queries';
import { resolveClampedServerPage } from '../admin/admin-order-status';

const AGENT_STORE_PAGE_SIZE = 20;

export function resolveAgentStoreOrderStatusMeta(
  status: string,
  dicts: {
    rf: ReturnType<typeof useRiskControlI18n>;
    ac: ReturnType<typeof useAdminCoreI18n>;
    ss: ReturnType<typeof useSaasI18n>;
    cm: ReturnType<typeof useCommerceI18n>;
    acc: ReturnType<typeof useAccountI18n>;
  }
): { label: string; bg: string; color: string } {
  const { rf, ac, ss, cm, acc } = dicts;
  switch (status) {
    case 'delivered':
      return { label: rf.ordFilterDelivered, bg: 'var(--success-soft)', color: 'var(--success)' };
    case 'pending_payment':
      return { label: rf.ordFilterPendingPay, bg: 'var(--warning-soft)', color: 'var(--warning)' };
    case 'paid':
      return { label: rf.ordFilterPaid, bg: 'var(--accent-soft)', color: 'var(--accent)' };
    case 'upstream_pending':
      return { label: ac.ordStatusDispatching, bg: 'var(--warning-soft)', color: 'var(--warning)' };
    case 'supply_reserved':
      return { label: ss.supplyReserved, bg: 'var(--accent-soft)', color: 'var(--accent)' };
    case 'awaiting_agent_funding':
      return { label: ss.payAwaitingFundingBadge, bg: 'var(--warning-soft)', color: 'var(--warning)' };
    case 'grouping':
      return { label: cm.statusGrouping, bg: 'var(--accent-soft)', color: 'var(--accent)' };
    case 'risk_review':
      return { label: rf.ordStatusRiskReview, bg: 'var(--danger-soft)', color: 'var(--danger)' };
    case 'fulfillment_failed':
    case 'failed':
      return { label: rf.ordFilterFailed, bg: 'var(--danger-soft)', color: 'var(--danger)' };
    case 'refunded':
    case 'refunding':
      return { label: rf.ordFilterRefunded, bg: 'var(--danger-soft)', color: 'var(--danger)' };
    case 'cancelled':
    case 'closed':
    case 'expired':
      return { label: acc.statusOrderClosed, bg: 'var(--bg-subtle)', color: 'var(--ink-muted)' };
    default:
      return { label: ac.ordStatusProcessing, bg: 'var(--bg-subtle)', color: 'var(--ink-secondary)' };
  }
}

export function AgentStoreOrdersTab({ onRefreshUser }: { onRefreshUser?: () => void } = {}) {
  const rf = useRiskControlI18n();
  const ac = useAdminCoreI18n();
  const ss = useSaasI18n();
  const cm = useCommerceI18n();
  const acc = useAccountI18n();
  const ag = useAgentI18n();
  const mt = useMailI18n();

  const [searchInput, setSearchInput] = useState('');
  const [appliedQ, setAppliedQ] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);
  const [busyOrderNo, setBusyOrderNo] = useState<string | null>(null);
  const busyOrderRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const retryFundingMutation = useRetryAgentOrderFundingMutation();
  const resendEmailMutation = useResendAgentOrderEmailMutation();

  const runOrderAction = async (orderNo: string, task: () => Promise<void>) => {
    if (busyOrderRef.current) return;
    busyOrderRef.current = true;
    setBusyOrderNo(orderNo);
    try {
      await task();
    } catch (err) {
      if (mountedRef.current) {
        toast.error(err instanceof Error ? err.message : ag.ovResendMailErr);
      }
    } finally {
      busyOrderRef.current = false;
      if (mountedRef.current) setBusyOrderNo(null);
    }
  };
  const ordersQuery = useAgentStoreOrdersQuery({
    q: appliedQ || undefined,
    status,
    page,
    limit: AGENT_STORE_PAGE_SIZE,
  });

  const items = ordersQuery.data?.items ?? [];
  const total = ordersQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / AGENT_STORE_PAGE_SIZE));
  const isFiltering = Boolean(appliedQ || status !== 'all');

  useEffect(() => {
    const clamped = resolveClampedServerPage({
      page,
      totalPages,
      hasResolvedData: ordersQuery.data !== undefined,
      isLoading: ordersQuery.isLoading,
    });
    if (clamped !== page) setPage(clamped);
  }, [ordersQuery.data, ordersQuery.isLoading, page, totalPages]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setAppliedQ(searchInput.trim());
    setPage(1);
  };

  return (
    <div className="paper-card rounded-2xl p-6 space-y-4 text-xs">
      {
        <details>
          <summary className="cursor-pointer font-bold">{ss.supplyTitle}</summary>
          <form
            className="mt-3 grid gap-3 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const data = new FormData(form);
              void runOrderAction('consign', async () => {
                await consign(
                  String(data.get('sku')).trim(),
                  String(data.get('source')).trim(),
                  String(data.get('price')),
                  Number(data.get('units'))
                );
                if (mountedRef.current) {
                  form.reset();
                  toast.auto(ss.supplyDone);
                }
              });
            }}
          >
            <label>
              {ss.supplySku}
              <input className="acct-input w-full" name="sku" required maxLength={36} />
            </label>
            <label>
              {ss.supplySource}
              <input className="acct-input w-full" name="source" required maxLength={36} />
            </label>
            <label>
              {ss.supplyPrice}
              <input
                className="acct-input w-full"
                name="price"
                type="number"
                min="0.01"
                step="0.01"
                required
              />
            </label>
            <label>
              {ss.supplyUnits}
              <input className="acct-input w-full" type="number" min="1" max="10000" name="units" required />
            </label>
            <button type="submit" className="acct-btn-primary sm:col-span-2" disabled={busyOrderNo !== null}>
              {ss.supplyConfirm}
            </button>
          </form>
        </details>
      }
      <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          aria-label={rf.ordSearchPlaceholder}
          placeholder={rf.ordSearchPlaceholder}
          className="acct-input flex-1 min-w-[200px]"
        />
        <select
          value={status}
          aria-label={rf.agentOrderColStatus}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
          className="acct-input w-auto"
        >
          <option value="all">{rf.ordFilterAllStatus}</option>
          <option value="delivered">{rf.ordFilterDelivered}</option>
          <option value="pending_payment">{rf.ordFilterPendingPay}</option>
          <option value="paid">{rf.ordFilterPaid}</option>
          <option value="supply_reserved">{ss.supplyReserved}</option>
          <option value="awaiting_agent_funding">{ss.payAwaitingFundingBadge}</option>
          <option value="grouping">{cm.statusGrouping}</option>
          <option value="risk_review">{rf.ordFilterRiskReview}</option>
          <option value="fulfillment_failed">{rf.ordFilterFailed}</option>
          <option value="refunded">{rf.ordFilterRefunded}</option>
        </select>
        <button
          type="submit"
          className="px-4 py-2 rounded-xl font-semibold cursor-pointer inline-flex items-center gap-1"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          <Search className="w-3.5 h-3.5" aria-hidden="true" />
          {rf.ordSearchBtn}
        </button>
        {isFiltering && (
          <button
            type="button"
            onClick={() => {
              setSearchInput('');
              setAppliedQ('');
              setStatus('all');
              setPage(1);
            }}
            className="px-3.5 py-2 rounded-xl border cursor-pointer"
            style={{ borderColor: 'var(--border-color)' }}
          >
            {rf.ordResetBtn}
          </button>
        )}
      </form>

      {ordersQuery.isLoading ? (
        <div className="py-12 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
        </div>
      ) : items.length === 0 ? (
        <p className="py-10 text-center" style={{ color: 'var(--ink-muted)' }}>
          {rf.agentOrdersEmpty}
        </p>
      ) : (
        <div className="space-y-3">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr
                  className="border-b"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
                >
                  <th className="py-2 pr-4">{rf.agentOrderColNo}</th>
                  <th className="py-2 pr-4">{rf.agentOrderColProduct}</th>
                  <th className="py-2 pr-4">{rf.agentOrderColEmail}</th>
                  <th className="py-2 pr-4">{rf.agentOrderColAmount}</th>
                  <th className="py-2 pr-4">{rf.agentOrderColStatus}</th>
                  <th className="py-2 text-right">{rf.agentOrderColTime}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((o) => {
                  const statusMeta = resolveAgentStoreOrderStatusMeta(o.status, {
                    rf,
                    ac,
                    ss,
                    cm,
                    acc,
                  });
                  return (
                    <tr
                      key={o.order_no}
                      className="border-b last:border-b-0"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      <td className="py-2.5 pr-4 font-mono-num">{o.public_order_no || o.order_no}</td>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium flex items-center gap-1.5 flex-wrap">
                          <span>{o.product_title}</span>
                          {o.is_private_product && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px]"
                              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                            >
                              {rf.agentPrivateBadge}
                            </span>
                          )}
                          {o.settlement_mode === 'tenant_direct_collect' && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px]"
                              style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                            >
                              {rf.agentDirectCollectBadge}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                          {o.spec_name} × {o.quantity}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 font-mono-num">{o.contact_email}</td>
                      <td className="py-2.5 pr-4 font-mono-num font-semibold">
                        ¥{Number(o.total_amount).toFixed(2)}
                        {o.payment_fee_amount > 0 && (
                          <span className="ml-1 text-[10px]" style={{ color: 'var(--ink-muted)' }}>
                            (+¥{o.payment_fee_amount.toFixed(2)})
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 pr-4">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className="inline-block px-2 py-0.5 rounded-full text-[10px] font-medium"
                            style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
                          >
                            {statusMeta.label}
                          </span>
                          {(o.status === 'supply_reserved' || o.status === 'awaiting_agent_funding') && (
                            <button
                              type="button"
                              disabled={busyOrderNo !== null}
                              onClick={() =>
                                void runOrderAction(o.order_no, async () => {
                                  await retryFundingMutation.mutateAsync(o.order_no);
                                  if (!mountedRef.current) return;
                                  toast.auto(
                                    o.status === 'supply_reserved' ? ss.deliveryDone : ss.payRetryFundingToast
                                  );
                                  onRefreshUser?.();
                                })
                              }
                              className="min-h-8 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
                              style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                            >
                              {o.status === 'supply_reserved' ? ss.retryDelivery : ss.payRetryFundingBtn}
                            </button>
                          )}
                          {o.status === 'delivered' && o.public_order_no && (
                            <button
                              type="button"
                              disabled={busyOrderNo !== null}
                              onClick={() =>
                                void runOrderAction(o.order_no, async () => {
                                  const res = await resendEmailMutation.mutateAsync(o.order_no);
                                  if (!mountedRef.current) return;
                                  toast.auto(orderMailStatusText(mt, res.mail_status));
                                })
                              }
                              className="px-2 py-0.5 rounded-lg border text-[10px] font-medium cursor-pointer disabled:opacity-50"
                              style={{ borderColor: 'var(--border-strong)', color: 'var(--ink-secondary)' }}
                            >
                              {ag.ovResendMailBtn}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 text-right font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                        {o.created_at}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <PaginationBar page={page} totalPages={totalPages} totalItems={total} onPageChange={setPage} />
          )}
        </div>
      )}
    </div>
  );
}

export function AgentStoreMembersTab() {
  const rf = useRiskControlI18n();
  const [searchInput, setSearchInput] = useState('');
  const [appliedQ, setAppliedQ] = useState('');
  const [page, setPage] = useState(1);

  const membersQuery = useAgentStoreMembersQuery({
    q: appliedQ || undefined,
    page,
    limit: AGENT_STORE_PAGE_SIZE,
  });

  const items = membersQuery.data?.items ?? [];
  const total = membersQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / AGENT_STORE_PAGE_SIZE));

  useEffect(() => {
    const clamped = resolveClampedServerPage({
      page,
      totalPages,
      hasResolvedData: membersQuery.data !== undefined,
      isLoading: membersQuery.isLoading,
    });
    if (clamped !== page) setPage(clamped);
  }, [membersQuery.data, membersQuery.isLoading, page, totalPages]);

  return (
    <div className="paper-card rounded-2xl p-6 space-y-4 text-xs">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedQ(searchInput.trim());
          setPage(1);
        }}
        className="flex flex-wrap items-center gap-2"
      >
        <input
          type="text"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          aria-label={rf.agentMemberSearchPh}
          placeholder={rf.agentMemberSearchPh}
          className="acct-input flex-1 min-w-[200px]"
        />
        <button
          type="submit"
          className="px-4 py-2 rounded-xl font-semibold cursor-pointer inline-flex items-center gap-1"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          <Search className="w-3.5 h-3.5" aria-hidden="true" />
          {rf.ordSearchBtn}
        </button>
        {appliedQ && (
          <button
            type="button"
            onClick={() => {
              setSearchInput('');
              setAppliedQ('');
              setPage(1);
            }}
            className="px-3.5 py-2 rounded-xl border cursor-pointer"
            style={{ borderColor: 'var(--border-color)' }}
          >
            {rf.ordResetBtn}
          </button>
        )}
      </form>

      {membersQuery.isLoading ? (
        <div className="py-12 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
        </div>
      ) : items.length === 0 ? (
        <div className="py-10 text-center space-y-2" style={{ color: 'var(--ink-muted)' }}>
          <Users className="w-6 h-6 mx-auto opacity-50" aria-hidden="true" />
          <p>{rf.agentMembersEmpty}</p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr
                  className="border-b"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
                >
                  <th className="py-2 pr-4">{rf.agentMemberColId}</th>
                  <th className="py-2 pr-4">{rf.agentMemberColEmail}</th>
                  <th className="py-2 pr-4">{rf.agentMemberColOrders}</th>
                  <th className="py-2 text-right">{rf.agentMemberColJoined}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((m) => (
                  <tr
                    key={m.id}
                    className="border-b last:border-b-0"
                    style={{ borderColor: 'var(--border-color)' }}
                  >
                    <td className="py-2.5 pr-4 font-semibold">
                      #{m.id} · {m.display_name}
                    </td>
                    <td className="py-2.5 pr-4 font-mono-num">{m.email}</td>
                    <td className="py-2.5 pr-4 font-mono-num">
                      {m.order_count} / ¥{m.total_spent.toFixed(2)}
                    </td>
                    <td className="py-2.5 text-right font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                      {m.created_at}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <PaginationBar page={page} totalPages={totalPages} totalItems={total} onPageChange={setPage} />
          )}
        </div>
      )}
    </div>
  );
}
