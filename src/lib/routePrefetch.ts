/**
 * 首屏渲染完成后的闲时路由预取与交互意图预热（自动识别省流模式与弱网环境）
 */

const prefetchedKeys = new Set<string>();

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function canPrefetchOnCurrentNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (conn?.saveData) return false;
  if (conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g') return false;
  return true;
}

function prefetchOnce(key: string, loader: () => Promise<unknown>): void {
  if (prefetchedKeys.has(key) || !canPrefetchOnCurrentNetwork()) return;
  prefetchedKeys.add(key);
  void loader().catch(() => {
    prefetchedKeys.delete(key);
  });
}

import { getStoredLocale, loadLocaleMessages } from '../i18n';

function warmupCheckoutLocaleShard(): void {
  const activeLocale = getStoredLocale();
  if (activeLocale === 'zh-CN') return;
  void loadLocaleMessages(activeLocale).catch(() => undefined);
  void import('../i18n/namespaces/commerce')
    .then((m) => m.preloadCommerceI18n(activeLocale))
    .catch(() => undefined);
  void import('../i18n/namespaces/risk-control')
    .then((m) => m.preloadRiskControlI18n(activeLocale))
    .catch(() => undefined);
}

function warmupAccountLocaleShard(): void {
  const activeLocale = getStoredLocale();
  if (activeLocale === 'zh-CN') return;
  void import('../i18n/namespaces/account')
    .then((m) => m.preloadAccountI18n(activeLocale))
    .catch(() => undefined);
}

export function prefetchProductCheckoutChunk(): void {
  prefetchOnce('chunk:product-checkout', () => import('../features/storefront/ProductCheckoutForm'));
  warmupCheckoutLocaleShard();
}

export function prefetchProductDetailRoute(): void {
  prefetchOnce('route:product-detail', () => import('../features/storefront/ProductDetailPage'));
  warmupCheckoutLocaleShard();
  if (typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1024px)').matches) {
    prefetchProductCheckoutChunk();
  }
}

export function prefetchOrdersRoute(): void {
  prefetchOnce('route:orders', () => import('../pages/OrdersPage'));
  warmupAccountLocaleShard();
}

export function prefetchHelpRoute(): void {
  prefetchOnce('route:help', () => import('../pages/HelpCenterPage'));
}

export function prefetchTwoFactorRoute(): void {
  prefetchOnce('route:2fa', () => import('../features/totp/TwoFactorPage'));
  const activeLocale = getStoredLocale();
  if (activeLocale !== 'zh-CN') {
    void import('../i18n/namespaces/totp')
      .then((m) => m.preloadTotpI18n(activeLocale))
      .catch(() => undefined);
  }
}

export function prefetchAccountRoute(): void {
  prefetchOnce('route:account', () => import('../features/account/AccountCenterPage'));
  warmupAccountLocaleShard();
}

export function prefetchDocsRoute(): void {
  prefetchOnce('route:docs', () => import('../features/docs/ApiDocsPage'));
  const activeLocale = getStoredLocale();
  if (activeLocale !== 'zh-CN') {
    void import('../i18n/namespaces/docs')
      .then((m) => m.preloadDocsI18n(activeLocale))
      .catch(() => undefined);
  }
}

export function prefetchAuthModalChunk(): void {
  prefetchOnce('modal:auth', () => import('../components/AuthModal'));
  warmupCheckoutLocaleShard();
}

export function prefetchSmartSearchChunk(): void {
  prefetchOnce('modal:search', () => import('../components/SmartSearchModal'));
}

export function prefetchRouteByPath(path: string): void {
  if (path.startsWith('/item/')) prefetchProductDetailRoute();
  else if (path.startsWith('/orders')) prefetchOrdersRoute();
  else if (path.startsWith('/help')) prefetchHelpRoute();
  else if (path.startsWith('/2fa')) prefetchTwoFactorRoute();
  else if (path.startsWith('/account')) prefetchAccountRoute();
  else if (path.startsWith('/docs')) prefetchDocsRoute();
}

/** 在目录页首屏渲染稳定后利用浏览器空闲帧静默预热高频购买与查单路由 */
export function scheduleStorefrontIdlePrefetch(): () => void {
  if (typeof window === 'undefined' || !canPrefetchOnCurrentNetwork()) {
    return () => undefined;
  }
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  const runWarmup = () => {
    prefetchProductDetailRoute();
    prefetchOrdersRoute();
  };
  if (typeof win.requestIdleCallback === 'function') {
    const idleId = win.requestIdleCallback(runWarmup, { timeout: 2500 });
    return () => win.cancelIdleCallback?.(idleId);
  }
  const timerId = window.setTimeout(runWarmup, 1400);
  return () => window.clearTimeout(timerId);
}
