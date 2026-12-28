import { publish } from './articles';
import { branchSession, branchSlug, cents } from './branch';
import { notices, publishPopup, save } from './branch-content';
import * as products from './branch-products';
import * as settings from './branch-settings';
import { mailApi } from './connectors';
import { updateAgent } from './governance';
import { yuan } from './platform';
import { supportApi } from './support.api';
/**
 * 代理分站工作台、分站定价与 B2B 批采联调领域 API 客户端
 */

import { z } from 'zod';
import { api } from '../../../shop';
import type { AgentInfo, AgentTierInfo, PaymentIntentInfo } from '../types';
import { getTiers, me, post, upgrade, type Workbench, withdraw, withdrawals } from './branch';
import { session } from './orders.api';

export interface AgentPricingSpecRow {
  spec_id: string;
  spec_name: string;
  main_price: number;
  cost_price: number;
  default_sell_price: number;
  custom_price: number | null;
  effective_sell_price: number;
  estimated_profit: number;
}

export interface AgentPricingProductRow {
  product_id: number;
  title: string;
  original_title: string;
  subtitle: string;
  original_subtitle: string;
  is_listed: boolean;
  has_content_override: boolean;
  override: {
    custom_title: string;
    custom_subtitle: string;
    custom_detail_markdown: string;
    custom_risk_notice: string;
  } | null;
  original_detail_markdown: string;
  original_risk_notice: string;
  specs: AgentPricingSpecRow[];
}

export type AgentMeResponse = Workbench;

export const agentApi = {
  getTiers: () => getTiers(),

  getMe: () => me(),

  recharge: async (payload: {
    target_tier_id?: number;
    target_tier_code?: string;
    payment_method?: string;
    desired_slug?: string;
    desired_brand_name?: string;
  }): Promise<{
    ok: boolean;
    added?: number;
    balance?: number;
    total_recharged?: number;
    unlocked_tier?: AgentTierInfo | null;
    auto_created_agent?: boolean;
    agent?: AgentInfo | null;
    requires_payment?: boolean;
    payment_intent?: PaymentIntentInfo;
  }> =>
    upgrade(payload).then((result) => ({
      ...result,
      auto_created_agent: payload.target_tier_id === 1,
      requires_payment: false,
      payment_intent: undefined,
      unlocked_tier: undefined,
    })),

  checkSlug: async (slug: string) => settings.availability(slug),

  updateBrand: async (payload: {
    slug?: string;
    brand_name?: string;
    brand_tagline?: string;
    announcement_banner?: string;
    support_label?: string;
    support_url?: string;
    support_note?: string;
    support_media_json?: string;
    support_links_json?: string;
    markup_percent?: number;
    theme_accent?: string;
    favicon_url?: string;
    og_image_url?: string;
    seo_title?: string;
    seo_description?: string;
    footer_text?: string;
  }) => settings.brand(payload),

  getNotices: async () => notices(),

  updateNoticeSettings: async (payload: Record<string, string>) =>
    payload.downline_popup_version && Object.keys(payload).every((k) => k.startsWith('downline_popup_'))
      ? publishPopup(branchSession(), payload)
      : save(payload).then(() => ({ ok: true })),

  deleteDownlinePopupHistory: (historyId: string) => publishPopup(branchSession(), {}, historyId),
  createAnnouncement: async (payload: {
    title: string;
    content: string;
    level: string;
    audience?: 'storefront' | 'direct_downlines';
    is_pinned: boolean;
  }) => publish('notice', payload, undefined, false, branchSession()),

  updateAnnouncement: async (
    id: number,
    payload: {
      title?: string;
      content?: string;
      level?: string;
      audience?: 'storefront' | 'direct_downlines';
      is_pinned?: boolean;
    }
  ) => publish('notice', payload, id, false, branchSession()),

  deleteAnnouncement: async (id: number) => publish('notice', {}, id, true, branchSession()),

  ...mailApi(branchSession),
  rotateKey: async () => {
    const token = session();
    const { active } = await api(
      z.object({ active: z.object({ id: z.uuid() }).nullable() }),
      token,
      '/agent/key'
    );
    const result = await api(
      z.object({ key: z.string() }),
      token,
      active ? '/agent/key/rotate' : '/agent/key',
      post(active ? { id: active.id } : {})
    );
    return { api_key: result.key };
  },

  getPricing: async () => products.pricing(),

  setCustomPrice: async (payload: { product_id: number; spec_id: string; custom_price: number | null }) =>
    products.batch(
      { mode: payload.custom_price === null ? 'reset_all' : 'markup_main_pct', targets: [payload] },
      payload.custom_price ?? undefined
    ),

  batchSetPricing: async (payload: {
    mode: 'markup_cost_pct' | 'markup_main_pct' | 'markup_cost_fixed' | 'reset_all';
    value?: number;
    rounding?: 'none' | 'integer' | 'point9';
    scope?: 'all';
    targets?: Array<{ product_id: number; spec_id: string }>;
  }) => products.batch(payload),

  updateProductOverride: async (
    productId: number,
    payload: {
      is_listed?: boolean;
      custom_title?: string | null;
      custom_subtitle?: string | null;
      custom_detail_markdown?: string | null;
      custom_risk_notice?: string | null;
    }
  ) => products.override(productId, payload),

  resetProductOverride: async (productId: number) => products.override(productId),

  createDownlineTier: async (payload: {
    code?: string;
    name: string;
    level_rank?: number;
    min_recharge: number;
    discount_rate: number;
    badge_color?: string;
    perks?: string[];
  }) => settings.saveTier(payload),

  updateDownlineTier: async (
    id: number,
    payload: {
      name?: string;
      level_rank?: number;
      min_recharge?: number;
      discount_rate?: number;
      badge_color?: string;
      perks?: string[];
    }
  ) => settings.saveTier(payload, id),

  deleteDownlineTier: async (id: number) => settings.saveTier({}, id, true),

  updateDirectDownline: (
    downlineId: number,
    payload: { tier_id?: number; status?: 'active' | 'suspended' }
  ) => updateAgent(downlineId, payload),

  listWithdrawals: () => withdrawals(),

  createWithdrawal: (payload: {
    amount: number;
    requestId: string;
    channel: 'alipay' | 'wechat' | 'usdt_trc20';
    account_info: string;
    account_name?: string;
  }) => withdraw(payload.amount, payload.requestId).then((r) => ({ ...r, offset_amount: 0 })),
  listTickets: async () => supportApi.list(1, true, branchSession()),

  getTicket: async (id: number) => supportApi.get(id, branchSession()),

  replyTicket: async (id: number, content: string, mark_resolved = false, revision: number) =>
    supportApi
      .branchReply(id, revision, content, mark_resolved, branchSession())
      .then((r) => ({ ...r, status: mark_resolved ? 'closed' : 'admin_replied' })),

  escalateTicket: (id: number, note?: string) =>
    api(
      z.object({ ok: z.boolean(), status: z.string() }),
      session(),
      '/branches/escalate',
      post({ slug: branchSlug(), id, note })
    ),
  async updateIpWhitelist(ip_whitelist: string) {
    const input = ip_whitelist.split(/\s+/).filter(Boolean);
    const { addresses } = await api(
      z.object({ addresses: z.array(z.string()) }),
      session(),
      '/agent/key/access',
      { method: 'PUT', body: JSON.stringify({ addresses: input }) }
    );
    return { ok: true, api_ip_whitelist: addresses.join('\n'), count: addresses.length };
  },
  async getAffiliateConfig() {
    const { creditPolicy: p } = await api(
      z.object({
        creditPolicy: z.object({
          version: z.int(),
          enabled: z.boolean(),
          bps: z.int(),
          minimum: z.string(),
          maximum: z.string(),
        }),
      }),
      branchSession(),
      '/referrals'
    );
    return {
      version: p.version,
      enabled: p.enabled,
      commission_rate: p.bps / 10000,
      min_order_amount: yuan(p.minimum),
      max_reward: yuan(p.maximum),
    };
  },
  async updateAffiliateConfig(input: {
    version: number;
    enabled: boolean;
    commission_rate: number;
    min_order_amount: number;
    max_reward: number;
  }) {
    const bps = Math.round(input.commission_rate * 10000);
    if (bps / 10000 !== input.commission_rate) throw new Error('INVALID');
    await api(
      z.object({ ok: z.literal(true) }),
      branchSession(),
      '/referrals/credits',
      post({
        version: input.version,
        bps,
        limits: {
          enabled: input.enabled,
          minimum: cents(input.min_order_amount),
          maximum: cents(input.max_reward),
        },
      })
    );
    return { ...input, ok: true, version: input.version + 1 };
  },
  testResellerApi: async (apiKey: string, endpoint: '/balance' | '/products') => {
    return api(z.unknown(), apiKey, `/reseller/v1/${endpoint.slice(1)}`);
  },
};
