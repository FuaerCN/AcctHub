/**
 * 全站 TanStack Query v5 统一 Query Key 工厂
 */

import type { AccountAffiliateQuery } from '../../shared/contracts/account.contract';
import type { StorefrontCheckoutPreviewInput } from '../../shared/contracts/storefront.contract';
import { currentBranch } from '../api/branch-session';

export const queryKeys = {
  // 前台公共域与认证
  bootstrap: (host?: string) => ['storefront', 'bootstrap', host || 'localhost'] as const,
  products: (params: { category?: string; q?: string; tag?: string }) =>
    ['storefront', 'products', params] as const,
  product: (idOrSlug: string, accessCode = '') => ['storefront', 'product', idOrSlug, accessCode] as const,
  checkoutPreview: (params: StorefrontCheckoutPreviewInput) =>
    ['storefront', 'checkout-preview', params] as const,
  helpArticles: () => ['storefront', 'help'] as const,

  me: (scope: string) => ['auth', 'me', scope] as const,
  setupStatus: () => ['setup', 'status'] as const,

  // 查单与支付
  orderHistory: (host?: string, userId?: number | null) =>
    ['orders', 'history', host || 'localhost', userId ?? 'guest'] as const,
  ordersLookup: () => ['orders', 'lookup'] as const,
  paymentIntent: (intentNo?: string, viewToken?: string) => ['payment', intentNo, viewToken] as const,

  // 会员中心
  accountSummary: () => ['account', 'summary'] as const,
  accountAffiliate: (page: AccountAffiliateQuery = {}, host?: string, scope?: string) =>
    ['account', 'affiliate', host || 'localhost', scope || 'guest', page] as const,
  accountOrders: () => ['account', 'orders'] as const,
  accountTransactions: (type?: string) => ['account', 'transactions', type || 'all'] as const,
  accountTickets: () => ['account', 'tickets'] as const,
  accountTicket: (id: number) => ['account', 'ticket', id] as const,
  accountSecurity: () => ['account', 'security'] as const,
  totpVault: (scope: string) => ['account', 'totp-vault', scope] as const,

  // 代理分站工作台
  agentTiers: () => ['agent', 'tiers'] as const,
  agentMe: () => ['agent', 'me'] as const,
  agentPricing: () => ['agent', 'pricing', currentBranch()?.id] as const,
  agentNotices: (userId?: number) => ['agent', 'notices', userId ?? 'anon', currentBranch()?.id] as const,
  agentTickets: () => ['agent', 'tickets', currentBranch()?.id] as const,
  agentTicket: (id: number) => ['agent', 'ticket', id, currentBranch()?.id] as const,
  agentMailConfig: () => ['agent', 'mail-config', currentBranch()?.id] as const,
  agentAffiliateConfig: () => ['agent', 'affiliate-config', currentBranch()?.id] as const,
  agentWithdrawals: () => ['agent', 'withdrawals'] as const,
  agentPrivateProducts: () => ['agent', 'private-products', currentBranch()?.id] as const,
  agentPrivateCards: (productId: number) =>
    ['agent', 'private-cards', productId, currentBranch()?.id] as const,
  agentStoreOrders: (params?: { q?: string; status?: string; page?: number; limit?: number }) =>
    ['agent', 'store-orders', params ?? {}, currentBranch()?.id] as const,
  agentStoreMembers: (params?: { q?: string; page?: number; limit?: number }) =>
    ['agent', 'store-members', params ?? {}, currentBranch()?.id] as const,
  agentDomains: () => ['agent', 'domains', currentBranch()?.id] as const,
  agentSiteSettings: () => ['agent', 'site-settings', currentBranch()?.id] as const,
  agentCoupons: () => ['agent', 'coupons', currentBranch()?.id] as const,
  agentHelp: () => ['agent', 'help', currentBranch()?.id] as const,
  agentPaymentPlugins: () => ['agent', 'payment-plugins', currentBranch()?.id] as const,
  agentMyStoreEntry: () => ['agent', 'my-store-entry', currentBranch()?.id] as const,

  // 运营总控后台
  adminOverview: (scope: string) => ['admin', 'overview', scope] as const,
  adminFinance: (days: number) => ['admin', 'finance', days] as const,
  adminCashflows: () => ['admin', 'finance', 'cashflows'] as const,
  adminMembers: (params: { q?: string; role?: string; status?: string; page?: number }) =>
    ['admin', 'members', params] as const,
  adminMemberTransactions: (userId: number) => ['admin', 'members', userId, 'transactions'] as const,
  adminMailConfig: () => ['admin', 'mail-config'] as const,
  adminAiConfig: () => ['admin', 'ai-config'] as const,
  adminCards: (productId: number) => ['admin', 'cards', productId] as const,
  adminTicket: (id: number) => ['admin', 'ticket', id] as const,
  adminAuditLogs: (filters?: Record<string, unknown>) => ['admin', 'audit-logs', filters ?? {}] as const,
  adminOrders: (params?: {
    q?: string;
    status?: string;
    payment_method?: string;
    page?: number;
    page_size?: number;
  }) => ['admin', 'orders-search', params ?? {}] as const,
  adminOrderDetail: (orderNo: string) => ['admin', 'order-detail', orderNo] as const,
  adminRiskOverview: () => ['admin', 'risk-overview'] as const,
  adminDomains: (status?: string) => ['admin', 'domains', status ?? 'all'] as const,
  adminSaasPolicy: () => ['admin', 'saas-policy'] as const,
  adminRefundPolicy: () => ['admin', 'refund-policy'] as const,
  adminOrderRefund: (orderNo: string) => ['admin', 'order-refund', orderNo] as const,
  adminAnnouncements: () => ['admin', 'announcements'] as const,
  adminHelp: () => ['admin', 'help'] as const,
  adminCoupons: () => ['admin', 'coupons'] as const,
  adminCdks: () => ['admin', 'cdks'] as const,
  adminTickets: () => ['admin', 'tickets'] as const,
  adminSettings: () => ['admin', 'settings'] as const,

  // 上游供应链
  upstreamSources: () => ['admin', 'upstreams', 'sources'] as const,
  upstreamItems: (sourceId: number) => ['admin', 'upstreams', 'items', sourceId] as const,
  upstreamBindings: (productId?: number) => ['admin', 'upstreams', 'bindings', productId ?? 'all'] as const,
  upstreamLedger: () => ['admin', 'upstreams', 'ledger'] as const,
};
