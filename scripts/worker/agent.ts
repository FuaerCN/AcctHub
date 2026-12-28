import { agentApi } from '../../apps/web/classic/src/api/agent.api';
import { popupHistory } from '../../apps/web/classic/src/api/branch-content';
import { getAuthScope } from '../../apps/web/classic/src/api/http';
import {
  type AgentCouponItem,
  type AgentHelpItem,
  tenantAgentApi,
} from '../../apps/web/classic/src/api/tenant-agent.api';
import type { Announcement, TenantDomainItem } from '../../apps/web/classic/src/types';
import { products } from './products';

// 演示数据仅随当前登录与 UTC 日期保存在此标签页内，不向网络发起代理测试。
const now = () => new Date().toISOString();
function initial(scope: string) {
  return {
    scope,
    id: 1,
    secret: '',
    whitelist: '',
    coupons: [] as AgentCouponItem[],
    help: [] as AgentHelpItem[],
    domains: [] as TenantDomainItem[],
    notices: [] as Announcement[],
    settings: {} as Record<string, string>,
    site: { show_api_docs: true, inherit_platform_help: true, header_links_json: '[]' },
    affiliate: { version: 0, enabled: false, commission_rate: 0, min_order_amount: 0, max_reward: 0 },
  };
}
let stored = initial('');
function state() {
  const scope = getAuthScope() + now().slice(0, 10);
  if (scope !== stored.scope) stored = initial(scope);
  return stored;
}
function find<T extends { id: number }>(items: T[], id: number) {
  const row = items.find((x) => x.id === id);
  if (!row) throw new Error('NOT_FOUND');
  return row;
}
function remove<T extends { id: number }>(items: T[], id: number) {
  items.splice(items.indexOf(find(items, id)), 1);
  return { ok: true };
}
const demo: Partial<typeof agentApi> = {
  async rotateKey() {
    const s = state();
    s.secret = `preview_${crypto.randomUUID()}`;
    return { api_key: s.secret };
  },
  async testResellerApi(key, endpoint) {
    if (!key || key !== state().secret) throw new Error('UNAUTHORIZED');
    return endpoint === '/balance'
      ? { balance: '5000' }
      : { items: products.map(({ sku, title, price, available }) => ({ sku, title, price, available })) };
  },
  async updateIpWhitelist(input) {
    const s = state();
    const values = [...new Set(input.split(/[\s,]+/).filter(Boolean))];
    s.whitelist = values.join('\n');
    return { ok: true, api_ip_whitelist: s.whitelist, count: values.length };
  },
  async getAffiliateConfig() {
    return { ...state().affiliate };
  },
  async updateAffiliateConfig(input) {
    if (input.version !== state().affiliate.version) throw new Error('STALE');
    state().affiliate = { ...input, version: input.version + 1 };
    return { ok: true, ...state().affiliate };
  },
  async getNotices() {
    const s = state();
    return {
      settings: { ...s.settings },
      announcements: structuredClone(s.notices),
      upstream_notices: [],
      upstream_popup: { enabled: false, title: '', content: '', frequency: '', version: '', source_name: '' },
    };
  },
  async updateNoticeSettings(input) {
    const settings = state().settings;
    const items = popupHistory(settings.downline_popup_history, input);
    Object.assign(settings, input, { downline_popup_history: JSON.stringify(items) });
    return { ok: true };
  },
  async deleteDownlinePopupHistory(id) {
    const s = state();
    const items = popupHistory(s.settings.downline_popup_history, {}, id);
    s.settings.downline_popup_history = JSON.stringify(items);
    return { ok: true, items };
  },
  async createAnnouncement(input) {
    const s = state(),
      id = s.id++;
    s.notices.push({
      ...input,
      id,
      title_en: '',
      content_en: '',
      is_pinned: Number(input.is_pinned),
      created_at: now(),
    });
    return { ok: true, id };
  },
  async updateAnnouncement(id, input) {
    const row = find(state().notices, id);
    const { is_pinned, ...fields } = input;
    Object.assign(row, fields);
    if (is_pinned !== undefined) row.is_pinned = Number(is_pinned);
    return { ok: true };
  },
  async deleteAnnouncement(id) {
    return remove(state().notices, id);
  },
  async checkSlug(slug) {
    const normalized = slug.toLowerCase().trim();
    const available = /^[a-z0-9][a-z0-9-]{0,47}$/.test(normalized) && normalized !== 'studio';
    return { available, normalized, reason: available ? '' : 'CONFLICT', suggestions: [] };
  },
};
Object.assign(agentApi, demo);
const branch: Partial<typeof tenantAgentApi> = {
  async getMyStoreEntry() {
    return { agent_id: 1, slug: 'studio', brand_name: '星尘 AI 研选社', target_origin: location.origin };
  },
  async listDomains() {
    const s = state();
    return {
      items: structuredClone(s.domains),
      quota: { allow_custom_domain: true, max_custom_domains: 1, used_custom_domains: s.domains.length },
      domain_config: { neutral_base_domain: '', saas_cname_target: '', cf_saas_enabled: false },
    };
  },
  async bindDomain({ hostname }) {
    const s = state();
    if (s.domains.length) throw new Error('CONFLICT');
    const domain: TenantDomainItem = {
      id: s.id++,
      agent_id: 1,
      hostname,
      domain_type: 'custom',
      is_primary: true,
      auth_mode: 'manual_approval',
      status: 'pending_review',
      verification_token: '',
      cf_hostname_id: '',
      ssl_status: '',
      authorized_at: null,
      expires_at: null,
      error_message: '',
      created_at: now(),
      updated_at: now(),
    };
    s.domains.push(domain);
    return { ok: true, message: '', domain };
  },
  async verifyDomainById(id) {
    const domain = find(state().domains, id);
    domain.status = 'active';
    domain.authorized_at = now();
    return { ok: true, status: domain.status, message: '', domain };
  },
  async setPrimaryDomain(id) {
    find(state().domains, id).is_primary = true;
    return { ok: true };
  },
  async deleteDomain(id) {
    return remove(state().domains, id);
  },
  async getSiteSettings() {
    return { ...state().site };
  },
  async updateSiteSettings(input) {
    return { ok: true, ...Object.assign(state().site, input) };
  },
  async listHelp() {
    return { items: structuredClone(state().help) };
  },
  async createHelp(input) {
    const s = state(),
      id = s.id++;
    s.help.push({
      title_en: '',
      content_en: '',
      sort_order: 0,
      ...input,
      id,
      owner_agent_id: 1,
      is_active: 1,
      created_at: now(),
    });
    return { ok: true, id };
  },
  async updateHelp(id, { is_active, ...input }) {
    const item = find(state().help, id);
    Object.assign(item, input);
    if (is_active !== undefined) item.is_active = Number(is_active);
    return { ok: true };
  },
  async deleteHelp(id) {
    return remove(state().help, id);
  },
  async listCoupons() {
    return { items: structuredClone(state().coupons) };
  },
  async createCoupon(input) {
    const s = state(),
      id = s.id++;
    if (s.coupons.some((c) => c.code === input.code)) throw new Error('CONFLICT');
    s.coupons.push({
      ...input,
      id,
      owner_agent_id: 1,
      expires_at: input.expires_at ?? null,
      used_count: 0,
      is_active: 1,
      created_at: now(),
    });
    return { ok: true, id };
  },
  async toggleCoupon(id, active) {
    find(state().coupons, id).is_active = Number(active);
    return { ok: true };
  },
  async deleteCoupon(id) {
    return remove(state().coupons, id);
  },
};
Object.assign(tenantAgentApi, branch);
