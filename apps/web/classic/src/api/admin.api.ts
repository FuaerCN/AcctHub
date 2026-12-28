import { financeActions } from './admin-finance';
import { publish } from './articles';
import { publishPopup } from './branch-content';
import { overview } from './management';
import { navigationApi } from './navigation';
import { session } from './orders.api';
import { productApi } from './product-editor';
import { supportApi } from './support.api';

/**
 * 运营总控后台与财务对账领域 API 客户端
 */

import type { EmailDeliveryLogRow, SiteMailConfigPublic } from '../types';
import type {
  AdminAuditLogRow,
  AdminCashflowsResponse,
  AdminMembersResponse,
  AdminMemberTransactionsResponse,
  FinanceReconciliationResponse,
} from './admin.types';
import { adminMembersApi } from './admin-members.api';
import { auditLogs, downloadAuditLogsCsv, downloadFinanceCsv, financeReconciliation } from './admin-reports';
import { apiRequest } from './http';

export type {
  AdminAuditLogRow,
  AdminCashflowsResponse,
  AdminMembersResponse,
  AdminMemberTransactionsResponse,
  FinanceReconciliationResponse,
};

type AgentTierLossPreview = {
  loss_confirmation: string | null;
  safe_min_discount: number;
  loss_items: Array<{
    product_title: string;
    spec_name: string;
    sell_price: number;
    cost_price: number;
    min_agent_price: number;
    loss_amount: number;
  }>;
};

export const adminApi = {
  overview,
  ...adminMembersApi,

  financeReconciliation,
  downloadFinanceCsv,
  updateSettings: (settings: Record<string, string>) =>
    settings.downline_popup_version && Object.keys(settings).every((k) => k.startsWith('downline_popup_'))
      ? publishPopup(session(), settings)
      : apiRequest('/api/admin/settings', { method: 'PUT', body: JSON.stringify(settings) }, { admin: true }),

  deleteDownlinePopupHistory: (historyId: string) => publishPopup(session(), {}, historyId),
  updateSaasConfig: (payload: {
    neutral_base_domain?: string;
    saas_cname_target?: string;
    cf_saas_zone_id?: string;
    cf_saas_api_token?: string;
    clear_cf_token?: boolean;
    agent_signup_platform_fee_pct?: number;
    agent_withdrawal_fee_pct?: number;
  }) =>
    apiRequest<{ ok: boolean }>(
      '/api/admin/saas-config',
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),

  ...financeActions,

  getTicket: supportApi.adminDetail,
  replyTicket: supportApi.adminReply,
  updateTicketStatus: supportApi.adminStatus,
  updateNotifyConfig: (payload: {
    tg_bot_token?: string;
    clear_tg_token?: boolean;
    tg_chat_id?: string;
    webhook_url?: string;
    events?: string[];
    low_stock_threshold?: number;
  }) =>
    apiRequest<{ ok: boolean }>(
      '/api/admin/notify-config',
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),

  testNotify: () =>
    apiRequest<{ ok: boolean; sentTelegram: boolean; sentWebhook: boolean }>(
      '/api/admin/notify-test',
      { method: 'POST' },
      { admin: true }
    ),

  ...navigationApi,
  ...productApi,
  createAnnouncement: (payload: {
    title: string;
    content: string;
    level: string;
    audience?: 'storefront' | 'direct_downlines';
    is_pinned: boolean;
  }) => publish('notice', payload),
  updateAnnouncement: (
    id: number,
    payload: {
      title?: string;
      content?: string;
      level?: string;
      audience?: 'storefront' | 'direct_downlines';
      is_pinned?: boolean;
    }
  ) => publish('notice', payload, id),
  deleteAnnouncement: (id: number) => publish('notice', {}, id, true),
  createHelp: (payload: { category: string; title: string; content: string; sort_order?: number }) =>
    publish('help', payload),
  updateHelp: (
    id: number,
    payload: { category?: string; title?: string; content?: string; sort_order?: number }
  ) => publish('help', payload, id),
  deleteHelp: (id: number) => publish('help', {}, id, true),
  updateAgent: (
    id: number,
    payload: {
      status?: string;
      commission_rate?: number;
      markup_percent?: number;
      tier_id?: number;
      allow_private_products_override?: number | null;
      allow_own_payment_override?: number | null;
    }
  ) =>
    apiRequest(`/api/admin/agents/${id}`, { method: 'PUT', body: JSON.stringify(payload) }, { admin: true }),

  createAgentTier: (payload: {
    code: string;
    name: string;
    level_rank: number;
    min_recharge: number;
    discount_rate: number;
    commission_rate: number;
    sub_override_rate: number;
    max_sub_agents: number;
    badge_color: string;
    perks: string[];
    allow_custom_domain?: boolean;
    max_custom_domains?: number;
    allow_private_products?: boolean;
    allow_own_payment?: boolean;
    loss_confirmation?: string;
  }) =>
    apiRequest('/api/admin/agent-tiers', { method: 'POST', body: JSON.stringify(payload) }, { admin: true }),

  previewNewAgentTierLoss: (code: string, discountRate: number) =>
    apiRequest<AgentTierLossPreview>(
      `/api/admin/agent-tiers/loss-preview?${new URLSearchParams({ code, discount_rate: String(discountRate) })}`,
      {},
      { admin: true }
    ),

  updateAgentTier: (
    id: number,
    payload: {
      name?: string;
      level_rank?: number;
      min_recharge?: number;
      discount_rate?: number;
      commission_rate?: number;
      sub_override_rate?: number;
      max_sub_agents?: number;
      badge_color?: string;
      allow_custom_domain?: boolean;
      max_custom_domains?: number;
      allow_private_products?: boolean;
      allow_own_payment?: boolean;
      loss_confirmation?: string;
    }
  ) =>
    apiRequest(
      `/api/admin/agent-tiers/${id}`,
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),
  previewAgentTierLoss: (id: number, discountRate: number) =>
    apiRequest<AgentTierLossPreview>(
      `/api/admin/agent-tiers/${id}/loss-preview?discount_rate=${encodeURIComponent(discountRate)}`,
      {},
      { admin: true }
    ),

  deleteAgentTier: (id: number) =>
    apiRequest(`/api/admin/agent-tiers/${id}`, { method: 'DELETE' }, { admin: true }),

  updatePaymentPlugin: (id: string, payload: { enabled?: boolean; config?: Record<string, string> }) =>
    apiRequest(
      `/api/admin/payment-plugins/${id}`,
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),

  getMailConfig: () =>
    apiRequest<{ config: SiteMailConfigPublic; logs: EmailDeliveryLogRow[] }>(
      '/api/admin/mail-config',
      {},
      { admin: true }
    ),

  updateMailConfig: (payload: Record<string, unknown>) =>
    apiRequest<{ ok: boolean; config: SiteMailConfigPublic }>(
      '/api/admin/mail-config',
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),

  sendTestMail: (to_email: string) =>
    apiRequest<{ ok: boolean; provider?: string }>(
      '/api/admin/mail-test',
      { method: 'POST', body: JSON.stringify({ to_email }) },
      { admin: true }
    ),

  resendOrderEmail: (orderNo: string) =>
    apiRequest<{ ok: boolean; to: string; mail_status: 'pending' | 'sent' | 'disabled' | 'failed' }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/resend-email`,
      { method: 'POST' },
      { admin: true }
    ),

  auditLogs,
  downloadAuditLogsCsv,
  syncPaymentFx: () =>
    apiRequest<{
      ok: boolean;
      snapshot: { usd_cny: number; usdt_cny: number; updated_at: string; source: string };
      guardMessage?: string;
    }>('/api/admin/payment-plugins/sync-fx', { method: 'POST' }, { admin: true }),
};
