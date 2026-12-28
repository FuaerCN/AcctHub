import { z } from 'zod';
import { api } from '../../../shop';
import { riskControlConfigSchema } from '../../shared/contracts/risk.contract';
import { call as connectorCall } from './connectors';
import { getAuthRevision } from './http';
import { session } from './orders.api';
import { key, skuFor, yuan } from './platform';

const address = z.object({
  id: z.int(),
  ip_pattern: z.string(),
  reason: z.string(),
  created_by: z.string(),
  created_at: z.string(),
});
const controls = z.object({
  sales: z.object({ paused: z.boolean(), version: z.int() }),
  delivery: z.object({
    held: z.boolean(),
    version: z.int(),
    reviews: z.int(),
    recent: z.int(),
    hourly: z.int(),
  }),
  blocks: z.array(address),
  events: z.array(
    z.object({
      id: z.int(),
      order_no: z.uuid(),
      summary: z.string(),
      created_at: z.string(),
      contact_email: z.string(),
      buyer_ip: z.string(),
      mail_alert_count: z.int(),
    })
  ),
  rule: z.object({
    version: z.int(),
    hourly: z.int().optional(),
    perIp: z.int().optional(),
    perBuyer: z.int().optional(),
    units: z.int().optional(),
    alerts: z.string().optional(),
    reviewCents: z.string(),
    minutes: z.number(),
    capacity: z.number(),
  }),
  budget: z.object({ version: z.int(), spent: z.string(), cents: z.string() }),
});
let revision: { auth: number; rule: number; budget: number; version: number; delivery: number } | undefined;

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
import { memberTarget } from './admin-members.api';
import { cents, ok, post } from './branch';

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
    const { sales, delivery, rule, budget, blocks, events } = await api(
      controls,
      session(),
      '/manage/controls'
    );
    if (auth !== getAuthRevision()) throw new Error('STALE');
    revision = {
      auth,
      rule: rule.version,
      budget: budget.version,
      version: sales.version,
      delivery: delivery.version,
    };
    return {
      config: riskControlConfigSchema.parse({
        emergency_mode: sales.paused ? 'maintenance' : delivery.held ? 'hold_delivery' : 'normal',
        max_upstream_daily_spend: yuan(budget.cents),
        review_order_amount_threshold: yuan(rule.reviewCents),
        max_cards_5m: rule.minutes === 5 ? rule.capacity : 0,
        max_cards_1h: rule.minutes === 60 ? rule.capacity : (rule.hourly ?? 0),
        max_pending_orders_per_email_10m: rule.perBuyer ?? 0,
        alert_emails: rule.alerts ?? '',
        max_pending_orders_per_ip_10m: rule.perIp ?? 0,
        review_order_qty_threshold: rule.units ?? 0,
      }),
      live_metrics: {
        cards_5m: delivery.recent,
        cards_1h: delivery.hourly,
        upstream_spend_today: yuan(budget.spent),
        risk_review_orders: delivery.reviews,
      },
      events: events.map((row) => ({
        ...row,
        severity: 'warning',
        event_type: 'risk.review',
        detail_json: '{}',
      })),
      ip_blacklist: blocks,
    };
  },
  async updateRiskConfig(cfg: RiskControlConfig) {
    const r = revision;
    if (!r || getAuthRevision() !== r.auth) throw new Error('STALE');
    const config = riskControlConfigSchema.parse(cfg);
    if (!config.min_cost_guard_enabled) throw new Error('INVALID');
    await api(
      ok,
      session(),
      '/manage/controls/rules',
      post({
        rule: {
          version: r.rule,
          minutes: 5,
          capacity: config.max_cards_5m,
          hourly: config.max_cards_1h,
          perIp: config.max_pending_orders_per_ip_10m,
          perBuyer: config.max_pending_orders_per_email_10m,
          units: config.review_order_qty_threshold,
          alerts: config.alert_emails,
          reviewCents: cents(config.review_order_amount_threshold),
        },
        budget: { version: r.budget, cents: cents(config.max_upstream_daily_spend) },
      })
    );
    return { ok: true, config };
  },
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
    connectorCall(
      z.object({ ok: z.boolean(), mail_sent_count: z.int(), event_id: z.int() }),
      'notify/risk',
      {}
    ),

  async addIpBlacklist(ip_pattern: string, reason = '') {
    const data = await api(
      z.object({ item: address }),
      session(),
      '/manage/controls/blocks',
      post({ ip_pattern, reason })
    );
    return { ok: true, ...data };
  },
  deleteIpBlacklist: (id: number) =>
    api(ok, session(), `/manage/controls/blocks/${id}`, { method: 'DELETE' }),
  searchOrders: (params: Parameters<typeof salePage>[0]) => salePage(params),
  getOrderDetail: saleDetail,
  approveRiskOrder: async (orderNo: string, note = '') => {
    await api(z.object({ ok: z.literal(true) }), session(), '/manage/fulfillment/approve', {
      method: 'POST',
      body: JSON.stringify({ id: z.uuid().parse(orderNo), note: note || undefined }),
    });
    return { ok: true, status: (await saleDetail(orderNo)).order.status };
  },
  async manualConfirmOrder(orderNo: string, manual_payload = '', note = '') {
    const result = await api(
      z.object({ ok: z.literal(true), status: z.literal('delivered') }),
      session(),
      '/manage/stock/confirm',
      { method: 'POST', body: JSON.stringify({ id: z.uuid().parse(orderNo), code: manual_payload, note }) }
    );
    return { ...result, delivered_payload: '' };
  },
  async lookupCards(q: string): Promise<{ matches: CardLookupMatch[] }> {
    const rows = await api(
      z.array(
        z.object({
          id: z.string(),
          sku: z.uuid(),
          title: z.string(),
          orderId: z.uuid().nullable(),
          sold: z.string().nullable(),
          state: z.string().nullable(),
          status: z.string(),
        })
      ),
      session(),
      '/manage/stock/lookup',
      { method: 'POST', body: JSON.stringify({ code: q }) }
    );
    return {
      matches: rows.map((r) => ({
        card_id: key(`card:${r.sku}:${r.id}`),
        product_id: key(r.sku),
        product_title: r.title,
        spec_id: 'default',
        status: r.status,
        is_loop: 0,
        order_no: r.orderId,
        sold_at: r.sold,
        card_content: `•••• · ${r.id}`,
        order_status: r.state ?? undefined,
      })),
    };
  },
  async exportCardsTxt(productId: number, specId?: string) {
    if (specId && specId !== 'default') throw new Error('INVALID');
    const { codes } = await api(z.object({ codes: z.array(z.string()) }), session(), '/manage/stock/export', {
      method: 'POST',
      body: JSON.stringify({ sku: skuFor(productId) }),
    });
    return new Blob([codes.join('\r\n')], { type: 'text/plain;charset=utf-8' });
  },
  resetMemberPassword: (id: number, password: string) => {
    const { buyer, version } = memberTarget(id);
    return api(ok, session(), '/manage/members/password', post({ buyer, version, password }));
  },
};
