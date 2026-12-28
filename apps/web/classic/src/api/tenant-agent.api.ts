import { publish } from './articles';
import { branchSession, branchSlug } from './branch';
import * as desk from './branch-content';
import * as products from './branch-products';
import * as settings from './branch-settings';
import { bindDomain, changeDomain, domains, listPlugins, savePlugin } from './governance';
/**
 * 分站 SaaS 自治能力 API 客户端（多域名授权、跨站入口、扩展配置、分站优惠券与帮助文章）
 */

import type { BundleItemDto } from '../../shared/index';
import type { ProductCustomField, ProductFaq, ProductSpec, WarrantyType } from '../types';

export interface AgentPrivateProductItem {
  id: number;
  category_id: number;
  slug: string;
  title: string;
  title_en?: string;
  subtitle: string;
  subtitle_en?: string;
  icon_key?: string;
  accent_color?: string;
  delivery_type?: string;
  tags?: string[];
  base_price: number;
  original_price: number | null;
  cost_price?: number | null;
  stock_mode?: string;
  manual_stock?: number;
  seat_total?: number;
  seat_used?: number;
  summary_markdown?: string;
  detail_markdown: string;
  risk_notice?: string;
  warranty_type?: WarrantyType;
  warranty_days?: number;
  warranty_summary?: string;
  specs?: ProductSpec[];
  tier_pricing?: Array<{ min_qty: number; discount_rate: number }>;
  faq?: ProductFaq[];
  custom_fields?: ProductCustomField[];
  is_featured?: number;
  is_active: number;
  sort_order?: number;
  sales_count: number;
  min_quantity?: number;
  max_quantity?: number;
  guestPolicy?: 'inherit' | 'allow' | 'members';
  is_hidden?: boolean;
  access_password?: string;
  flash_sale_price?: number | null;
  flash_sale_start_at?: string;
  flash_sale_end_at?: string;
  flash_sale_limit?: number;
  bundle_items?: BundleItemDto[];
  group_buy_enabled?: boolean;
  group_buy_size?: number;
  group_buy_price?: number | null;
  group_buy_hours?: number;
  allow_card_selection?: boolean;
  card_select_fee?: number;
  member_price?: number | null;
  available_cards: number;
  created_at: string;
}

export interface AgentCouponItem {
  id: number;
  owner_agent_id: number;
  code: string;
  name: string;
  discount_type: 'fixed' | 'percent';
  discount_value: number;
  min_order_amount: number;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  is_active: number;
  created_at: string;
}

export interface AgentHelpItem {
  id: number;
  owner_agent_id: number;
  category: string;
  title: string;
  title_en: string;
  content: string;
  content_en: string;
  sort_order: number;
  is_active: number;
  created_at: string;
}

export const tenantAgentApi = {
  getMyStoreEntry: async () => settings.entry(),

  listDomains: () => domains(branchSlug()),
  bindDomain,
  setPrimaryDomain: (id: number) => changeDomain(id, { action: 'primary' }).then(() => ({ ok: true })),
  verifyDomainById: (id: number) => changeDomain(id, { action: 'verify' }),
  deleteDomain: (id: number) => changeDomain(id, { action: 'remove' }).then(() => ({ ok: true })),
  getSiteSettings: async () => desk.siteSettings(),

  updateSiteSettings: async (payload: {
    show_api_docs?: boolean;
    inherit_platform_help?: boolean;
    header_links_json?: string;
  }) => desk.siteSettings(payload),

  listCoupons: async () => desk.campaigns(),

  createCoupon: async (payload: {
    code: string;
    name: string;
    discount_type: 'fixed' | 'percent';
    discount_value: number;
    min_order_amount: number;
    max_uses: number;
    expires_at?: string;
  }) => desk.campaign(payload),

  toggleCoupon: async (id: number, is_active: boolean) => desk.updateCampaign(id, is_active),

  deleteCoupon: async (id: number) => desk.updateCampaign(id, null),

  listHelp: async () => desk.help(),

  createHelp: async (payload: {
    category: string;
    title: string;
    title_en?: string;
    content: string;
    content_en?: string;
    sort_order?: number;
  }) => publish('help', payload, undefined, false, branchSession()),

  updateHelp: async (
    id: number,
    payload: {
      category?: string;
      title?: string;
      title_en?: string;
      content?: string;
      content_en?: string;
      sort_order?: number;
      is_active?: boolean;
    }
  ) => publish('help', payload, id, payload.is_active === false, branchSession()),

  deleteHelp: async (id: number) => publish('help', {}, id, true, branchSession()),

  // 分站私有商品与自有卡密库存
  listPrivateProducts: async () => products.products(),

  createPrivateProduct: async (payload: Record<string, unknown>) => products.write(payload),

  updatePrivateProduct: async (id: number, payload: Record<string, unknown>) => products.write(payload, id),

  deletePrivateProduct: async (id: number) => products.archive(id),

  listPrivateCards: async (productId: number) => products.cards(productId),

  importPrivateCards: async (
    productId: number,
    lines: string,
    spec_id = 'default',
    options?: { is_loop?: boolean; dedupe?: boolean }
  ) => products.importCards(productId, lines, spec_id, options),

  deletePrivateCard: async (cardId: number) => products.deleteCard(cardId),

  // 分站自有收款通道与待补款订单补发
  listOwnPaymentPlugins: () => listPlugins(branchSession()),
  updateOwnPaymentPlugin: (id: string, payload: { enabled?: boolean; config?: Record<string, unknown> }) =>
    savePlugin(branchSession(), id, payload),
  retryOrderDelivery: desk.deliverOrder,
  listStoreOrders: (params: { q?: string; status?: string; page?: number; limit?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.status && params.status !== 'all') sp.set('status', params.status);
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    return desk.actualOrders(sp);
  },

  listStoreMembers: (params: { q?: string; page?: number; limit?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    return desk.actualMembers(sp);
  },
};
