/**
 * 总控后台订单流水、补发邮件和退款处理。
 */

import { Loader2, Search } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PaginationBar } from '../../components/ui/PaginationBar';
import { fmt, useI18n } from '../../i18n';
import { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import { useCommerceI18n } from '../../i18n/namespaces/commerce';
import { orderMailStatusText, useMailI18n } from '../../i18n/namespaces/mail';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { useSaasI18n } from '../../i18n/namespaces/saas';
import {
  useAdminOrderRefundQuery,
  useAdminOrdersQuery,
  useManualFulfillOrderMutation,
  useResendAdminOrderEmailMutation,
} from '../../queries/admin-ops.queries';
import { AdminOrdersTable } from './AdminOrdersTable';
import type { AdminOrderRow } from './admin.types';
import { resolveClampedServerPage, shouldClearCompletedManualTarget } from './admin-order-status';

const LazyAdminCashflowTables = lazy(() =>
  import('./AdminCashflowTables').then((m) => ({ default: m.AdminCashflowTables }))
);
const LazyAdminOrderDetailDrawer = lazy(() =>
  import('./AdminOrderDetailDrawer').then((m) => ({ default: m.AdminOrderDetailDrawer }))
);
const LazyAdminRefundPolicyButton = lazy(() =>
  import('./AdminRefundPanel').then((m) => ({ default: m.AdminRefundPolicyButton }))
);
const LazyAdminRefundPanel = lazy(() =>
  import('./AdminRefundPanel').then((m) => ({ default: m.AdminRefundPanel }))
);

const ADMIN_ORDERS_WINDOW_STEP = 50;

interface AdminOrdersTabProps {
  initialStatusFilter?: string;
  orders: AdminOrderRow[];
  isSuperAdmin: boolean;
  onJumpToUpstreams: () => void;
  onEditProductById?: (productId: number) => void;
  onReload?: () => Promise<void>;
  onStorefrontUpdated?: () => void;
  showToast: (msg: string) => void;
}

export function AdminOrdersTab({
  initialStatusFilter = 'all',
  orders,
  isSuperAdmin,
  onJumpToUpstreams,
  onEditProductById,
  onReload,
  onStorefrontUpdated,
  showToast,
}: AdminOrdersTabProps) {
  const { messages: t } = useI18n();
  const ac = useAdminCoreI18n();
  const cm = useCommerceI18n();
  const mt = useMailI18n();
  const rf = useRiskControlI18n();
  const ss = useSaasI18n();
  const [visibleLimit, setVisibleLimit] = useState(ADMIN_ORDERS_WINDOW_STEP);
  const [searchPage, setSearchPage] = useState(1);
  const [subTab, setSubTab] = useState<'products' | 'upgrades' | 'recharges'>('products');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQ, setAppliedQ] = useState('');
  const [statusFilter, setStatusFilter] = useState(initialStatusFilter);
  const [payFilter, setPayFilter] = useState('all');
  const [detailOrderNo, setDetailOrderNo] = useState<string | null>(null);
  const [manualOrderNo, setManualOrderNo] = useState<string | null>(null);
  const manualOrderNoRef = useRef<string | null>(manualOrderNo);
  manualOrderNoRef.current = manualOrderNo;
  const [manualCards, setManualCards] = useState('');
  const [refundOrderNo, setRefundOrderNo] = useState<string | null>(null);
  const [resendingOrderNo, setResendingOrderNo] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const resendingBusyRef = useRef(false);
  const manualFulfillBusyRef = useRef(false);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resendingBusyRef.current = false;
      manualFulfillBusyRef.current = false;
    };
  }, []);

  const refundQuery = useAdminOrderRefundQuery(refundOrderNo);
  const manualFulfillMutation = useManualFulfillOrderMutation();
  const resendEmailMutation = useResendAdminOrderEmailMutation();
  const submittingDelivery = manualFulfillMutation.isPending;

  const resetTransientOrderPanels = useCallback(() => {
    setRefundOrderNo(null);
    if (!manualFulfillBusyRef.current) {
      setManualOrderNo(null);
      setManualCards('');
    }
  }, []);

  useEffect(() => {
    setStatusFilter(initialStatusFilter || 'all');
    setSearchPage(1);
    resetTransientOrderPanels();
  }, [initialStatusFilter, resetTransientOrderPanels]);

  useEffect(() => {
    if (!refundQuery.error) return;
    showToastRef.current(refundQuery.error instanceof Error ? refundQuery.error.message : ac.refLoadFailed);
    setRefundOrderNo(null);
  }, [refundQuery.error, ac.refLoadFailed]);

  const isFiltering = Boolean(appliedQ || statusFilter !== 'all' || payFilter !== 'all');
  const searchQuery = useAdminOrdersQuery(
    {
      q: appliedQ || undefined,
      status: statusFilter,
      payment_method: payFilter,
      page: searchPage,
      page_size: ADMIN_ORDERS_WINDOW_STEP,
    },
    subTab === 'products' && isFiltering
  );

  const displayedOrders: AdminOrderRow[] = isFiltering ? (searchQuery.data?.items ?? []) : orders;
  const searchTotal = searchQuery.data?.total ?? 0;
  const searchTotalPages = Math.max(1, Math.ceil(searchTotal / ADMIN_ORDERS_WINDOW_STEP));
  useEffect(() => {
    if (!isFiltering || subTab !== 'products') return;
    const clamped = resolveClampedServerPage({
      page: searchPage,
      totalPages: searchTotalPages,
      hasResolvedData: searchQuery.data !== undefined,
      isLoading: searchQuery.isLoading,
    });
    if (clamped !== searchPage) setSearchPage(clamped);
  }, [isFiltering, searchPage, searchQuery.data, searchQuery.isLoading, searchTotalPages, subTab]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换筛选条件时重置渐进式渲染窗口
  useEffect(() => {
    setVisibleLimit(ADMIN_ORDERS_WINDOW_STEP);
  }, [appliedQ, statusFilter, payFilter, subTab]);
  const hasMoreOrders = !isFiltering && displayedOrders.length > visibleLimit;
  const windowedOrders = useMemo(
    () => (hasMoreOrders ? displayedOrders.slice(0, visibleLimit) : displayedOrders),
    [displayedOrders, hasMoreOrders, visibleLimit]
  );
  return (
    <div className="paper-card rounded-2xl p-6 overflow-x-auto space-y-4">
      <Suspense
        fallback={
          <div className="pb-3.5 border-b" style={{ borderColor: 'var(--border-color)' }}>
            <h2 className="font-serif-editorial text-lg font-semibold">{ac.ordTitle}</h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--ink-secondary)' }}>
              {ac.ordSubtitle}
            </p>
          </div>
        }
      >
        <LazyAdminRefundPolicyButton title={ac.ordTitle} subtitle={ac.ordSubtitle} />
      </Suspense>
      <div className="flex items-center gap-1.5 flex-wrap">
        {(
          [
            ['products', ac.ordTabProducts],
            ['upgrades', ac.ordTabUpgrades],
            ['recharges', ac.ordTabRecharges],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              setSubTab(k);
              if (k !== 'products') {
                resetTransientOrderPanels();
              }
            }}
            className="px-3.5 py-1.5 rounded-full text-xs font-medium border cursor-pointer"
            style={{
              backgroundColor: subTab === k ? 'var(--accent-soft)' : 'var(--bg-surface)',
              borderColor: subTab === k ? 'transparent' : 'var(--border-color)',
              color: subTab === k ? 'var(--accent)' : 'var(--ink-secondary)',
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {subTab !== 'products' ? (
        <Suspense
          fallback={
            <div className="py-10 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          }
        >
          <LazyAdminCashflowTables mode={subTab} />
        </Suspense>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedQ(searchInput.trim());
              setSearchPage(1);
              resetTransientOrderPanels();
            }}
            className="flex flex-wrap items-center gap-2 text-xs"
          >
            <input
              type="text"
              aria-label={rf.ordSearchPlaceholder}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={rf.ordSearchPlaceholder}
              className="acct-input h-9 flex-1 min-w-[200px] text-xs"
            />
            <select
              aria-label={rf.ordFilterAllStatus}
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setSearchPage(1);
                resetTransientOrderPanels();
              }}
              className="acct-input h-9 w-auto text-xs"
            >
              <option value="all">{rf.ordFilterAllStatus}</option>
              <option value="risk_review">{rf.ordStatusRiskReview}</option>
              <option value="delivered">{rf.ordFilterDelivered}</option>
              <option value="pending_payment">{rf.ordFilterPendingPay}</option>
              <option value="paid">{rf.ordFilterPaid}</option>
              <option value="upstream_pending">{ac.ordStatusDispatching}</option>
              <option value="awaiting_agent_funding">{ss.payAwaitingFundingBadge}</option>
              <option value="grouping">{cm.statusGrouping}</option>
              <option value="fulfillment_failed">{rf.ordFilterFailed}</option>
              <option value="refunded">{rf.ordFilterRefunded}</option>
            </select>
            <select
              aria-label={rf.ordFilterAllPay}
              value={payFilter}
              onChange={(e) => {
                setPayFilter(e.target.value);
                setSearchPage(1);
                resetTransientOrderPanels();
              }}
              className="acct-input h-9 w-auto text-xs"
            >
              <option value="all">{rf.ordFilterAllPay}</option>
              <option value="balance">balance</option>
              <option value="epay">epay</option>
              <option value="alipay_f2f">alipay_f2f</option>
              <option value="stripe">stripe</option>
              <option value="usdt_trc20">usdt_trc20</option>
              <option value="usdt_erc20">usdt_erc20</option>
              <option value="usdt_bep20">usdt_bep20</option>
            </select>
            <button
              type="submit"
              className="h-9 px-3.5 rounded-xl font-semibold cursor-pointer inline-flex items-center gap-1"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              <Search className="w-3.5 h-3.5" />
              {rf.ordSearchBtn}
            </button>
            {isFiltering && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setAppliedQ('');
                  setStatusFilter('all');
                  setPayFilter('all');
                  setSearchPage(1);
                  resetTransientOrderPanels();
                }}
                className="h-9 px-3 rounded-xl border cursor-pointer"
                style={{ borderColor: 'var(--border-color)' }}
              >
                {rf.ordResetBtn}
              </button>
            )}
          </form>
          {manualOrderNo && (
            <form
              className="my-4 grid gap-2"
              onSubmit={async (event) => {
                event.preventDefault();
                if (submittingDelivery || manualFulfillBusyRef.current) return;
                const targetOrderNo = manualOrderNo;
                manualFulfillBusyRef.current = true;
                try {
                  const result = await manualFulfillMutation.mutateAsync({
                    orderNo: targetOrderNo,
                    payload: { cards_text: manualCards },
                  });
                  if (!mountedRef.current) return;
                  if (shouldClearCompletedManualTarget(manualOrderNoRef.current, targetOrderNo)) {
                    manualOrderNoRef.current = null;
                    setManualOrderNo(null);
                    setManualCards('');
                  }
                  onStorefrontUpdated?.();
                  await onReload?.();
                  if (!mountedRef.current) return;
                  showToast(`${mt.manualDeliveryCompleted} · ${orderMailStatusText(mt, result.mail_status)}`);
                } catch (error) {
                  if (!mountedRef.current) return;
                  showToast(error instanceof Error ? error.message : ac.ordStatusException);
                } finally {
                  manualFulfillBusyRef.current = false;
                }
              }}
            >
              <label htmlFor="manual-order-credentials">
                {mt.manualDeliveryLabel} · {manualOrderNo}
              </label>
              <textarea
                id="manual-order-credentials"
                className="acct-input"
                placeholder={mt.manualDeliveryPlaceholder}
                rows={3}
                value={manualCards}
                onChange={(event) => setManualCards(event.target.value)}
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  className="acct-btn"
                  disabled={submittingDelivery || !manualCards.trim()}
                >
                  {mt.manualDeliverySubmit}
                </button>
                <button
                  type="button"
                  className="acct-btn"
                  disabled={submittingDelivery}
                  onClick={() => {
                    if (manualFulfillBusyRef.current) return;
                    setManualOrderNo(null);
                    setManualCards('');
                  }}
                >
                  {mt.manualDeliveryCancel}
                </button>
              </div>
            </form>
          )}
          {refundOrderNo && refundQuery.data && (
            <Suspense fallback={null}>
              <LazyAdminRefundPanel
                key={refundOrderNo}
                orderNo={refundOrderNo}
                view={refundQuery.data}
                onClose={() => setRefundOrderNo(null)}
                onComplete={async () => {
                  setRefundOrderNo(null);
                  onStorefrontUpdated?.();
                  await onReload?.();
                }}
              />
            </Suspense>
          )}
          {isFiltering && searchQuery.isLoading ? (
            <div className="py-10 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          ) : displayedOrders.length === 0 ? (
            <p className="text-xs py-8 text-center" style={{ color: 'var(--ink-muted)' }}>
              {ac.ordEmpty}
            </p>
          ) : (
            <AdminOrdersTable
              orders={windowedOrders}
              isSuperAdmin={isSuperAdmin}
              submittingDelivery={submittingDelivery}
              resendingOrderNo={resendingOrderNo}
              refundLoadingOrderNo={refundQuery.isFetching ? refundOrderNo : null}
              dicts={{ ac, cm, mt, rf, ss }}
              onEditProductById={onEditProductById}
              onOpenDetail={setDetailOrderNo}
              onOpenManualDelivery={(orderNo) => {
                if (manualFulfillBusyRef.current) return;
                setManualCards('');
                setManualOrderNo(orderNo);
              }}
              onJumpToUpstreams={onJumpToUpstreams}
              onResendEmail={(orderNo) => {
                void (async () => {
                  if (resendingBusyRef.current) return;
                  resendingBusyRef.current = true;
                  setResendingOrderNo(orderNo);
                  try {
                    const res = await resendEmailMutation.mutateAsync(orderNo);
                    if (!mountedRef.current) return;
                    showToast(orderMailStatusText(mt, res.mail_status));
                    await onReload?.();
                  } catch (err) {
                    if (!mountedRef.current) return;
                    showToast(err instanceof Error ? err.message : ac.ordResendFailErr);
                  } finally {
                    resendingBusyRef.current = false;
                    if (mountedRef.current) setResendingOrderNo(null);
                  }
                })();
              }}
              onOpenRefund={setRefundOrderNo}
            />
          )}
          {isFiltering && searchTotalPages > 1 && (
            <PaginationBar
              page={searchPage}
              totalPages={searchTotalPages}
              totalItems={searchTotal}
              onPageChange={(nextPage) => {
                setSearchPage(nextPage);
                resetTransientOrderPanels();
              }}
            />
          )}
          {hasMoreOrders && (
            <div className="pt-2 flex justify-center">
              <button
                type="button"
                onClick={() =>
                  setVisibleLimit((prev) => Math.min(displayedOrders.length, prev + ADMIN_ORDERS_WINDOW_STEP))
                }
                className="px-4 py-1.5 rounded-full border text-xs font-medium cursor-pointer"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--ink-secondary)' }}
              >
                {fmt(t.loadMoreProducts, { remaining: displayedOrders.length - visibleLimit })}
              </button>
            </div>
          )}
        </>
      )}
      {detailOrderNo && (
        <Suspense fallback={null}>
          <LazyAdminOrderDetailDrawer
            orderNo={detailOrderNo}
            onClose={() => setDetailOrderNo(null)}
            onChanged={async () => {
              onStorefrontUpdated?.();
              await onReload?.();
            }}
            showToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
}
