import { financeActions } from './admin-finance';
import { previewLoss, saveLevel } from './admin-levels';
import { publish } from './articles';
import { publishPopup } from './branch-content';
import { mailApi, notifyApi } from './connectors';
import { savePlugin, savePolicy, updateAgent } from './governance';
import { overview } from './management';
import { navigationApi } from './navigation';
import { session } from './orders.api';
import { productApi } from './product-editor';
import { supportApi } from './support.api';

/**
 * 运营总控后台与财务对账领域 API 客户端
 */

import type {
  AdminAuditLogRow,
  AdminCashflowsResponse,
  AdminMembersResponse,
  AdminMemberTransactionsResponse,
  FinanceReconciliationResponse,
} from './admin.types';
import { adminMembersApi } from './admin-members.api';
import { auditLogs, downloadAuditLogsCsv, downloadFinanceCsv, financeReconciliation } from './admin-reports';
import { syncFx } from './connectors';
import { savePresentation } from './presentation';

export type {
  AdminAuditLogRow,
  AdminCashflowsResponse,
  AdminMembersResponse,
  AdminMemberTransactionsResponse,
  FinanceReconciliationResponse,
};

export const adminApi = {
  overview,
  ...adminMembersApi,

  financeReconciliation,
  downloadFinanceCsv,
  updateSettings: async (settings: Record<string, string>) =>
    settings.downline_popup_version && Object.keys(settings).every((k) => k.startsWith('downline_popup_'))
      ? publishPopup(session(), settings)
      : savePresentation(session(), settings),

  deleteDownlinePopupHistory: (historyId: string) => publishPopup(session(), {}, historyId),
  updateSaasConfig: (payload: {
    neutral_base_domain?: string;
    saas_cname_target?: string;
    cf_saas_zone_id?: string;
    cf_saas_api_token?: string;
    clear_cf_token?: boolean;
    agent_signup_platform_fee_pct?: number;
    agent_withdrawal_fee_pct?: number;
  }) => savePolicy(payload),

  ...financeActions,

  getTicket: supportApi.adminDetail,
  replyTicket: supportApi.adminReply,
  updateTicketStatus: supportApi.adminStatus,
  ...notifyApi,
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
      shop_limit?: number;
      extra_levels?: number;
      allow_private_products_override?: number | null;
      allow_own_payment_override?: number | null;
    }
  ) => updateAgent(id, payload),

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
  }) => saveLevel(payload),

  previewNewAgentTierLoss: (_code: string, discountRate: number) => previewLoss(discountRate),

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
  ) => saveLevel(payload, id),
  previewAgentTierLoss: (_id: number, discountRate: number) => previewLoss(discountRate),

  deleteAgentTier: (id: number) => saveLevel({}, id, true),

  updatePaymentPlugin: (id: string, payload: { enabled?: boolean; config?: Record<string, string> }) =>
    savePlugin(session(), id, payload),

  ...mailApi(session),
  auditLogs,
  downloadAuditLogsCsv,
  syncPaymentFx: syncFx,
};
