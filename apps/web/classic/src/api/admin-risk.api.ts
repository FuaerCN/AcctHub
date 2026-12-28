import { z } from 'zod';
import { api } from '../../../shop';
import { riskControlConfigSchema } from '../../shared/contracts/risk.contract';
import { getAuthRevision } from './http';
import { session } from './orders.api';
import { yuan } from './platform';

const controls = z.object({
  sales: z.object({ paused: z.boolean(), version: z.int() }),
  delivery: z.object({
    held: z.boolean(),
    version: z.int(),
    reviews: z.int(),
    recent: z.int(),
    hourly: z.int(),
  }),
  rule: z.object({ reviewCents: z.string(), minutes: z.number(), capacity: z.number() }),
  budget: z.object({ spent: z.string(), cents: z.string() }),
});
let revision: { auth: number; version: number; delivery: number } | undefined;

import { saleDetail, salePage } from './sales';
/**
 * 安全风控、订单高级检索/审核/人工补单、卡密反查/导出与管理员代重置密码 API 客户端
 */

import type {
  IpBlacklistItemDto,
  RiskControlConfig,
  RiskEmergencyMode,
  RiskEventDto,
} from '../../shared/index';
import { apiDownloadBlob, apiRequest } from './http';

export interface AdminRiskOverviewResponse {
  config: RiskControlConfig;
  live_metrics: {
    cards_5m: number;
    cards_1h: number;
    upstream_spend_today: number;
    risk_review_orders: number;
  };
  ip_blacklist: IpBlacklistItemDto[];
  events: RiskEventDto[];
}

export interface AdminOrderSearchItem {
  id: number;
  order_no: string;
  public_order_no: string | null;
  product_id: number;
  product_title: string;
  spec_id: string;
  spec_name: string;
  quantity: number;
  unit_price: number;
  total_amount: number;
  payment_fee_amount: number;
  discount_amount: number;
  promo_used_amount: number;
  commission_amount: number;
  contact_email: string;
  buyer_ip: string;
  payment_method: string;
  channel: string;
  status: string;
  risk_flag: string;
  risk_note: string;
  fulfillment_source: string;
  upstream_error: string;
  agent_id: number | null;
  tenant_slug: string | null;
  created_at: string;
}

export interface AdminOrderDetailResponse {
  order: AdminOrderSearchItem & {
    user_id: number | null;
    product_owner_agent_id: number;
    coupon_code: string | null;
    coupon_discount: number;
    settlement_mode: string;
    upstream_order_no: string;
    upstream_cost_total: number;
    upstream_status: string;
    custom_inputs: Record<string, string>;
    delivered_payload: string;
    warranty_type: string;
    warranty_days: number;
    warranty_summary: string;
  };
  payment_intent: {
    intent_no: string;
    provider: string;
    currency: string;
    amount_cny: number;
    pay_amount: number;
    status: string;
    fulfill_status: string;
    provider_trade_no: string;
    paid_at: string | null;
    created_at: string;
  } | null;
}

export interface CardLookupMatch {
  card_id: number;
  product_id: number;
  product_title: string;
  spec_id: string;
  status: string;
  is_loop: number;
  order_no: string | null;
  sold_at: string | null;
  card_content: string;
  contact_email?: string;
  buyer_ip?: string;
  order_status?: string;
}

export const adminRiskApi = {
  getRiskOverview: async (): Promise<AdminRiskOverviewResponse> => {
    const auth = getAuthRevision();
    const { sales, delivery, rule, budget } = await api(controls, session(), '/manage/controls');
    if (auth !== getAuthRevision()) throw new Error('STALE');
    revision = { auth, version: sales.version, delivery: delivery.version };
    return {
      config: riskControlConfigSchema.parse({
        emergency_mode: sales.paused ? 'maintenance' : delivery.held ? 'hold_delivery' : 'normal',
        max_upstream_daily_spend: yuan(budget.cents),
        review_order_amount_threshold: yuan(rule.reviewCents),
        max_cards_5m: rule.minutes === 5 ? rule.capacity : 0,
        max_cards_1h: rule.minutes === 60 ? rule.capacity : 0,
        max_pending_orders_per_email_10m: 0,
        max_pending_orders_per_ip_10m: 0,
        review_order_qty_threshold: 0,
      }),
      live_metrics: {
        cards_5m: delivery.recent,
        cards_1h: delivery.hourly,
        upstream_spend_today: yuan(budget.spent),
        risk_review_orders: delivery.reviews,
      },
      events: [],
      ip_blacklist: [],
    };
  },
  updateRiskConfig: (cfg: RiskControlConfig) =>
    apiRequest<{ ok: boolean; config: RiskControlConfig }>(
      '/api/admin/risk/config',
      { method: 'PUT', body: JSON.stringify(cfg) },
      { admin: true }
    ),

  switchEmergencyMode: async (emergency_mode: RiskEmergencyMode, reason = '') => {
    if (!revision || getAuthRevision() !== revision.auth) throw new Error('STALE');
    const { version, delivery } = revision;
    await api(z.object({ ok: z.literal(true) }), session(), '/manage/controls', {
      method: 'POST',
      body: JSON.stringify({ version, delivery, mode: emergency_mode, reason: reason || emergency_mode }),
    });
    return { ok: true, emergency_mode };
  },
  sendTestAlert: () =>
    apiRequest<{ ok: boolean; mail_sent_count: number; event_id: number }>(
      '/api/admin/risk/test-alert',
      { method: 'POST' },
      { admin: true }
    ),

  addIpBlacklist: (ip_pattern: string, reason = '') =>
    apiRequest<{ ok: boolean; item: IpBlacklistItemDto }>(
      '/api/admin/risk/ip-blacklist',
      { method: 'POST', body: JSON.stringify({ ip_pattern, reason }) },
      { admin: true }
    ),

  deleteIpBlacklist: (id: number) =>
    apiRequest<{ ok: boolean }>(`/api/admin/risk/ip-blacklist/${id}`, { method: 'DELETE' }, { admin: true }),

  searchOrders: (params: Parameters<typeof salePage>[0]) => salePage(params),
  getOrderDetail: saleDetail,
  approveRiskOrder: async (orderNo: string, note = '') => {
    await api(z.object({ ok: z.literal(true) }), session(), '/manage/fulfillment/approve', {
      method: 'POST',
      body: JSON.stringify({ id: z.uuid().parse(orderNo), note: note || undefined }),
    });
    return { ok: true, status: (await saleDetail(orderNo)).order.status };
  },
  manualConfirmOrder: (orderNo: string, manual_payload = '', note = '') =>
    apiRequest<{ ok: boolean; status: string; delivered_payload: string }>(
      `/api/admin/orders/${encodeURIComponent(orderNo)}/manual-confirm`,
      { method: 'POST', body: JSON.stringify({ manual_payload, note }) },
      { admin: true }
    ),

  lookupCards: (q: string) =>
    apiRequest<{ matches: CardLookupMatch[] }>(
      `/api/admin/cards/lookup?q=${encodeURIComponent(q)}`,
      {},
      { admin: true }
    ),

  exportCardsTxt: (productId: number, specId?: string) => {
    const qs = specId ? `?spec_id=${encodeURIComponent(specId)}` : '';
    return apiDownloadBlob(`/api/admin/products/${productId}/cards/export${qs}`, { admin: true });
  },

  resetMemberPassword: (userId: number, new_password: string) =>
    apiRequest<{ ok: boolean }>(
      `/api/admin/members/${userId}/password`,
      { method: 'PUT', body: JSON.stringify({ new_password }) },
      { admin: true }
    ),
};
