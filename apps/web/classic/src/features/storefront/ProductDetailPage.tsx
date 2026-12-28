/**
 * 商品独立详情与结账页容器（基于 TanStack Query v5 管理实时商品、口令解锁、一键复购、桌面双栏与移动端按需结账抽屉）
 */

import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Loader2, RefreshCw, ShoppingBag, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { resolveLocalizedField } from '../../../shared/domain/i18n';
import { formatYuanPrice } from '../../../shared/domain/money';
import { invalidateOuterStorefrontQueries } from '../../app/query-client';
import { CartLink } from '../../components/CartLink';
import { useI18n } from '../../i18n';
import { useCommerceI18n } from '../../i18n/namespaces/commerce';
import { useCommonModalsI18n } from '../../i18n/namespaces/common-modals';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { cartKey, updateCart } from '../../lib/cart';
import { useDisplayCurrency } from '../../lib/currency';
import { prefetchProductCheckoutChunk } from '../../lib/routePrefetch';
import { trapContainerTabFocus } from '../../lib/uiHelpers';
import { useProductQuery, useProductsQuery } from '../../queries/storefront.queries';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, UserProfile } from '../../types';
import { notifyOrderCompletionToast } from './orderCompletionToast';
import type { MobileCheckoutSummary } from './ProductCheckoutForm';
import { ProductDetailContent } from './ProductDetailContent';

const LazyProductCheckoutForm = lazy(() =>
  import('./ProductCheckoutForm').then((m) => ({ default: m.ProductCheckoutForm }))
);
const LazyProductAccessGate = lazy(() =>
  import('../commerce/ProductAccessGate').then((m) => ({ default: m.ProductAccessGate }))
);
const LazyAsyncCashierModal = lazy(() =>
  import('../../components/AsyncCashierModal').then((m) => ({ default: m.AsyncCashierModal }))
);

function detectDesktopViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(min-width: 1024px)').matches;
}

function ProductCheckoutSkeleton() {
  return (
    <aside
      aria-busy="true"
      className="lg:col-span-5 xl:col-span-4 lg:sticky lg:top-20 paper-card rounded-2xl p-6 space-y-4"
    >
      <div className="h-9 w-36 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />
      <div className="h-20 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />
      <div className="h-12 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />
      <div className="h-28 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />
      <div className="h-11 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />
    </aside>
  );
}

interface ProductDetailPageProps {
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  onBalanceChange: (newBalance: number) => void;
  onRefreshUser: () => void;
  onOpenAuth: () => void;
}

function Alternatives({ category, id }: { category: string; id: number }) {
  const sf = useStorefrontI18n();
  const { formatMoney } = useDisplayCurrency();
  const products = useProductsQuery({ category });
  const matches = products.data?.items
    .filter((p) => p.id !== id && p.available_stock > 0 && p.category?.slug === category)
    .slice(0, 3);
  if (!matches?.length) return null;
  return (
    <aside className="mb-5 rounded-2xl border border-[var(--border-color)] p-4 text-sm">
      <h2 className="font-semibold mb-2">{sf.alternatives}</h2>
      <div className="flex flex-wrap gap-2">
        {matches.map((p) => (
          <Link
            key={p.id}
            className="rounded-xl px-3 py-2 bg-[var(--bg-subtle)] hover:text-[var(--accent)] break-words max-w-full"
            to={`/item/${p.slug || p.id}`}
          >
            {p.title} · {formatMoney(p.price)}
          </Link>
        ))}
      </div>
    </aside>
  );
}
export function ProductDetailPage({
  bootstrap,
  user,
  onBalanceChange,
  onRefreshUser,
  onOpenAuth,
}: ProductDetailPageProps) {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const initialSpecId = (searchParams.get('spec') || '').trim();
  const isRebuy = searchParams.get('rebuy') === '1';
  const initialGroupBuyCode = (searchParams.get('gb') || '').trim().toUpperCase();
  const hasDirectCheckoutIntent = Boolean(isRebuy || initialGroupBuyCode || initialSpecId);

  const [accessCode, setAccessCode] = useState(() => (searchParams.get('code') || '').trim());
  const [attemptedUnlock, setAttemptedUnlock] = useState(false);
  const [isDesktop, setIsDesktop] = useState<boolean>(detectDesktopViewport);
  const [mobileDrawerMounted, setMobileDrawerMounted] = useState<boolean>(hasDirectCheckoutIntent);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState<boolean>(hasDirectCheckoutIntent);
  const [mobileSummary, setMobileSummary] = useState<MobileCheckoutSummary | null>(null);

  const queryClient = useQueryClient();
  const { locale, messages: t } = useI18n();
  const sf = useStorefrontI18n();
  const cm = useCommerceI18n();
  const m = useCommonModalsI18n();
  const { currency, formatMoney } = useDisplayCurrency();
  const mobileDrawerRef = useRef<HTMLDivElement>(null);
  const mobileCloseBtnRef = useRef<HTMLButtonElement>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);

  const closeMobileDrawer = useCallback((restoreFocus = false) => {
    setMobileDrawerOpen(false);
    if (restoreFocus && typeof window !== 'undefined') {
      requestAnimationFrame(() => mobileTriggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktop(mql.matches);
    sync();
    mql.addEventListener('change', sync);
    return () => mql.removeEventListener('change', sync);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换商品路由时重置已同步的规格摘要
  useEffect(() => {
    setMobileSummary(null);
  }, [id]);

  useEffect(() => {
    if (isDesktop || !mobileDrawerOpen || typeof window === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusId = requestAnimationFrame(() => {
      if (mobileDrawerRef.current && !mobileDrawerRef.current.contains(document.activeElement)) {
        mobileCloseBtnRef.current?.focus();
      }
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMobileDrawer(true);
        return;
      }
      trapContainerTabFocus(mobileDrawerRef.current, e);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(focusId);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [closeMobileDrawer, isDesktop, mobileDrawerOpen]);

  const openMobileDrawer = useCallback(() => {
    setMobileDrawerMounted(true);
    setMobileDrawerOpen(true);
  }, []);

  const productQuery = useProductQuery(id, accessCode);
  const product = productQuery.data?.product ?? null;
  const accessLocked = Boolean(productQuery.data?.access_locked);
  const openGroupBuys = productQuery.data?.open_group_buys ?? [];

  const [activePaymentIntent, setActivePaymentIntent] = useState<PaymentIntentInfo | null>(null);
  const [paidResetSignal, setPaidResetSignal] = useState(0);

  const refetchProduct = productQuery.refetch;
  const handleDelivered = useCallback(
    (_order: OrderRecord, balance?: number) => {
      if (typeof balance === 'number') onBalanceChange(balance);
      setMobileDrawerOpen(false);
      onRefreshUser();
      void refetchProduct();
    },
    [onBalanceChange, onRefreshUser, refetchProduct]
  );

  const handleRequirePayment = useCallback((intent: PaymentIntentInfo) => {
    setMobileDrawerOpen(false);
    setActivePaymentIntent(intent);
  }, []);

  if (productQuery.isLoading) {
    return (
      <main
        aria-busy="true"
        className="max-w-6xl mx-auto px-4 py-24 flex flex-col items-center gap-3"
        style={{ color: 'var(--ink-muted)' }}
      >
        <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--accent)' }} aria-hidden="true" />
        <span className="text-sm">{sf.loadingProduct}</span>
      </main>
    );
  }

  if (productQuery.isError || !product) {
    const errText = productQuery.error instanceof Error ? productQuery.error.message : sf.productNotFound;
    return (
      <main className="max-w-3xl mx-auto px-4 py-20 text-center">
        <h1 className="font-editorial text-2xl font-semibold">{errText}</h1>
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 mt-4 px-4 py-2 rounded-full text-xs font-medium no-underline"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          {t.backToCatalog}
        </Link>
      </main>
    );
  }

  if (accessLocked) {
    return (
      <main className="max-w-[1320px] mx-auto px-4 sm:px-6 py-10">
        <Suspense
          fallback={<div className="max-w-md mx-auto h-48 rounded-2xl animate-pulse bg-[var(--bg-subtle)]" />}
        >
          <LazyProductAccessGate
            productTitle={product.title}
            loading={productQuery.isFetching}
            hasAttemptedWrong={attemptedUnlock && Boolean(accessCode)}
            onUnlock={(code) => {
              setAttemptedUnlock(true);
              setAccessCode(code);
            }}
          />
        </Suspense>
      </main>
    );
  }

  const activeBarPrice = mobileSummary ? mobileSummary.payableAmount : product.price;
  const fmtStartingPrice = currency === 'CNY' ? formatYuanPrice(activeBarPrice) : formatMoney(activeBarPrice);
  const isSoldOut = (mobileSummary ? mobileSummary.stock : product.available_stock) <= 0;

  return (
    <main className="max-w-[1320px] mx-auto px-4 sm:px-6 py-6 sm:py-8 pb-24 lg:pb-8">
      {/* 面包屑导航 */}
      <nav
        aria-label="Breadcrumb"
        className="flex flex-wrap items-center justify-between gap-3 mb-6 text-xs"
        style={{ color: 'var(--ink-muted)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 font-medium hover:underline no-underline"
            style={{ color: 'var(--ink-secondary)' }}
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            {t.backToCatalog}
          </Link>
          <span aria-hidden="true">/</span>
          {product.category && (
            <>
              <span>
                {resolveLocalizedField({
                  locale,
                  baseZh: product.category.name,
                  legacyEn: product.category.name_en,
                  field: 'title',
                })}
              </span>
              <span aria-hidden="true">/</span>
            </>
          )}
          <span
            aria-current="page"
            className="truncate max-w-[260px] sm:max-w-md"
            style={{ color: 'var(--ink-primary)' }}
          >
            {product.title}
          </span>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <span className="font-mono-num hidden sm:inline">ITEM #{product.id}</span>
          <CartLink user={user} bootstrap={bootstrap} product={product} />
        </div>
      </nav>

      {isSoldOut && product.category?.slug && (
        <Alternatives category={product.category.slug} id={product.id} />
      )}
      {isRebuy && (
        <div
          className="mb-5 px-4 py-3 rounded-2xl border flex items-center gap-2 text-xs font-medium"
          style={{
            borderColor: 'var(--success)',
            backgroundColor: 'var(--success-soft)',
            color: 'var(--success)',
          }}
        >
          <RefreshCw className="w-3.5 h-3.5 shrink-0" />
          <span>{cm.rebuyBannerTitle}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-7 items-start">
        <ProductDetailContent product={product} />

        {isDesktop && (
          <Suspense fallback={<ProductCheckoutSkeleton />}>
            <LazyProductCheckoutForm
              key={product.id}
              product={product}
              bootstrap={bootstrap}
              user={user}
              initialSpecId={initialSpecId}
              accessCode={accessCode}
              openGroupBuys={openGroupBuys}
              initialGroupBuyCode={initialGroupBuyCode}
              paidResetSignal={paidResetSignal}
              onOpenAuth={onOpenAuth}
              onDelivered={handleDelivered}
              onRequirePayment={handleRequirePayment}
            />
          </Suspense>
        )}
      </div>

      {/* 移动端吸底快捷结账栏（未唤起前零加载 ProductCheckoutForm，触摸/聚焦提前预热包与语种字典，关闭抽屉后实时同步已选规格总价） */}
      {!isDesktop && !mobileDrawerOpen && (
        <div
          className="lg:hidden fixed inset-x-0 bottom-0 z-30 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] flex items-center justify-between gap-3 backdrop-blur-md"
          style={{
            borderColor: 'var(--border-color)',
            backgroundColor: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
          }}
        >
          <div className="min-w-0">
            <div
              className="font-mono-num text-lg font-semibold leading-tight"
              style={{ color: 'var(--ink-primary)' }}
            >
              {fmtStartingPrice}
            </div>
            <div
              className="text-[11px] font-medium truncate"
              style={{ color: isSoldOut ? 'var(--danger)' : 'var(--success)' }}
            >
              {mobileSummary?.specName
                ? `${mobileSummary.specName} × ${mobileSummary.quantity} · ${product.stock_label}`
                : product.stock_label}
            </div>
          </div>
          <button
            ref={mobileTriggerRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={mobileDrawerOpen}
            onPointerEnter={prefetchProductCheckoutChunk}
            onTouchStart={prefetchProductCheckoutChunk}
            onFocus={prefetchProductCheckoutChunk}
            onClick={openMobileDrawer}
            className="min-h-10 px-5 py-2.5 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 shrink-0 touch-manipulation"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            <ShoppingBag className="w-3.5 h-3.5" aria-hidden="true" />
            {isSoldOut ? sf.restockBtn : sf.selectSpecTitle}
          </button>
        </div>
      )}

      {/* 移动端首次按需挂载、关闭保活秒开的结账底部抽屉（保留已选规格/优惠券/表单输入，支持点击遮罩收起与防穿透滚动锁） */}
      {!isDesktop && mobileDrawerMounted && (
        <div
          role="dialog"
          aria-modal={mobileDrawerOpen ? 'true' : undefined}
          aria-hidden={!mobileDrawerOpen}
          aria-label={sf.selectSpecTitle}
          hidden={!mobileDrawerOpen}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeMobileDrawer(true);
          }}
          className={mobileDrawerOpen ? 'lg:hidden fixed inset-0 z-40 flex flex-col justify-end' : 'hidden'}
          style={{ backgroundColor: 'rgb(0 0 0 / 0.45)' }}
        >
          <div
            ref={mobileDrawerRef}
            className="max-h-[88dvh] overflow-y-auto overscroll-contain rounded-t-3xl border-t p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-color)' }}
          >
            <div
              className="flex items-center justify-between pb-3 mb-2 border-b"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <span className="text-sm font-semibold">{sf.selectSpecTitle}</span>
              <button
                ref={mobileCloseBtnRef}
                type="button"
                aria-label={m.closeBtnAria}
                onClick={() => closeMobileDrawer(true)}
                className="min-w-9 min-h-9 p-2 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
                style={{ color: 'var(--ink-secondary)', backgroundColor: 'var(--bg-subtle)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <Suspense fallback={<ProductCheckoutSkeleton />}>
              <LazyProductCheckoutForm
                key={product.id}
                product={product}
                bootstrap={bootstrap}
                user={user}
                initialSpecId={initialSpecId}
                accessCode={accessCode}
                openGroupBuys={openGroupBuys}
                initialGroupBuyCode={initialGroupBuyCode}
                paidResetSignal={paidResetSignal}
                onOpenAuth={onOpenAuth}
                onDelivered={handleDelivered}
                onRequirePayment={handleRequirePayment}
                onSummaryChange={setMobileSummary}
              />
            </Suspense>
          </div>
        </div>
      )}

      {activePaymentIntent && (
        <Suspense fallback={null}>
          <LazyAsyncCashierModal
            intent={activePaymentIntent}
            onClose={() => setActivePaymentIntent(null)}
            onTerminalClose={() => setPaidResetSignal((n) => n + 1)}
            onPaid={({ order, balance }) => {
              setPaidResetSignal((n) => n + 1);
              if (order) {
                if (activePaymentIntent.biz_ref)
                  updateCart(
                    cartKey(bootstrap?.tenant.slug, user),
                    product.slug,
                    'paid',
                    activePaymentIntent.biz_ref
                  );
                notifyOrderCompletionToast(order, {
                  isSignedIn: Boolean(user),
                  sf,
                });
              }
              if (typeof balance === 'number') onBalanceChange(balance);
              setActivePaymentIntent(null);
              onRefreshUser();
              void Promise.all([
                queryClient.invalidateQueries({ queryKey: ['account'] }),
                invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false }),
              ]);
              void productQuery.refetch();
            }}
          />
        </Suspense>
      )}
    </main>
  );
}
