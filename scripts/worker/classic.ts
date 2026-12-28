import './agent';
import { z } from 'zod';
import type { AgentMeDto } from '../../apps/web/classic/shared/contracts/agent.contract';
import { installReadModel } from '../../apps/web/classic/src/api/http';
import { loadDirectory, supplyPreview, yuan } from '../../apps/web/classic/src/api/platform';
import './upstream';
import { api } from '../../apps/web/shop';
import { products } from './products';
import { Banner } from './site/Banner';

supplyPreview({
  Banner,
  offers: products,
  brand: new URLSearchParams(location.search).get('tenant') === 'studio' ? '星尘 AI 研选社' : 'AcctHub',
  capabilities: {
    allow_custom_domain: true,
    max_custom_domains: 1,
    allow_private_products: true,
    allow_own_payment: true,
    show_api_docs: true,
    inherit_platform_help: true,
  },
  announcement: '演示商城 · 仅供体验，请勿提交真实资料或资金。每日 UTC 00:00 重置。',
  async enter(role) {
    const key = 'accthub.demo.seed';
    const seed =
      sessionStorage.getItem(key) ?? (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
    sessionStorage.setItem(key, seed);
    return (
      await api(z.object({ token: z.string().length(64) }), '', '/demo/login', {
        method: 'POST',
        body: JSON.stringify({ seed, role }),
      })
    ).token;
  },
});

const brand = '星尘 AI 研选社';
const agent = {
  id: 1,
  user_id: 1,
  slug: 'studio',
  brand_name: brand,
  brand_tagline: '',
  markup_percent: 0,
  commission_rate: 0,
  api_key: '',
  status: 'active',
  total_revenue: 0,
  total_commission: 0,
  created_at: '',
};
const finance = z.object({
  wallet: z.string(),
  withdrawable: z.string(),
  debt: z.string(),
  report: z.object({ sales: z.string(), tierIncome: z.string() }).optional(),
});
installReadModel(async (path, token, signal) => {
  const route = path.split('?')[0];
  if (route === '/api/agent/tiers') return { owner_agent_id: 0, site_brand: brand, tiers: [] };

  if (route === '/api/setup/status')
    return { initialized: true, requires_setup: false, is_production: false, has_admin_secret: false };
  if (route === '/api/auth/oauth/providers') return { providers: [] };
  if (!token) return;
  if (route === '/api/admin/saas-policy')
    return {
      main_hostnames: location.hostname,
      saas_allow_private_products_global: true,
      saas_allow_own_payment_global: true,
      private_product_platform_fee_pct: 0,
    };
  if (route === '/api/admin/ai/config')
    return {
      config: {
        provider: 'openai_compatible',
        model: '',
        base_url: '',
        temperature: 0.5,
        system_prompt: '',
        has_api_key: false,
        api_key_masked: '',
      },
    };
  if (route === '/api/agent/orders' || route === '/api/agent/members')
    return { items: [], total: 0, page: 1, limit: 20 };
  if (route === '/api/agent/pricing') {
    const { items } = await loadDirectory();
    return {
      tier_name: brand,
      discount_rate: 1,
      default_markup_percent: 0,
      items: items.map((p) => ({
        product_id: p.id,
        title: p.title,
        original_title: p.title,
        subtitle: p.subtitle,
        original_subtitle: p.subtitle,
        is_listed: true,
        has_content_override: false,
        override: null,
        original_detail_markdown: p.detail_markdown,
        original_risk_notice: p.risk_notice,
        specs: [
          {
            spec_id: 'default',
            spec_name: p.title,
            main_price: p.price,
            cost_price: p.price,
            default_sell_price: p.price,
            custom_price: null,
            effective_sell_price: p.price,
            estimated_profit: 0,
          },
        ],
      })),
    };
  }
  if (route === '/api/agent/private-products')
    return { items: [], categories: (await loadDirectory()).bootstrap.groups.flatMap((g) => g.categories) };
  if (route === '/api/agent/coupons') return { items: [] };
  if (route === '/api/agent/site-settings')
    return { show_api_docs: true, inherit_platform_help: true, header_links_json: '[]' };
  if (route === '/api/auth/oauth/bindings') return { bindings: [] };
  if (route === '/api/account/totp-vault') return { items: [] };
  if (route === '/api/agent/withdrawals') {
    const data = await api(finance, token, '/finance', { signal });
    return { balance: yuan(data.withdrawable), receivable_amount: yuan(data.debt), withdrawals: [] };
  }
  if (route === '/api/agent/me') {
    const me = await api(z.object({ role: z.string() }), token, '/auth/me', { signal });
    const wallet = await api(finance, token, '/finance', { signal });
    return {
      agent: me.role === 'agent' ? agent : null,
      tier: null,
      next_tier: null,
      all_tiers: [],
      my_downline_tiers: [],
      total_recharged: 0,
      balance: yuan(wallet.wallet),
      receivable_amount: yuan(wallet.debt),
      sub_agents: [],
      direct_sub_count: 0,
      total_downline_count: 0,
      commission_ledger: [],
      withdrawals: [],
      recharge_records: [],
      recent_orders: [],
      domain_config: { neutral_base_domain: '', saas_cname_target: '', cf_saas_enabled: false },
    } satisfies AgentMeDto;
  }
  if (route === '/api/agent/notices')
    return { settings: {}, announcements: [], upstream_notices: [], upstream_popup: null };
  if (route === '/api/agent/tickets') return { tickets: [] };
});
