import { z } from 'zod';
import { layout } from '../../../../../packages/contracts/navigation';
import { catalog } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import type { AdminOverview } from '../features/admin/admin.types';
import { displayLevel, rememberLevels } from './admin-levels';
import { content } from './articles';
import { branches } from './branch';
import { preferences } from './branch-content';
import { notifySettings } from './connectors';
import { listPlugins } from './governance';
import { getGuestPolicy, productPolicy } from './guest-policy';
import { getAuthRevision } from './http';
import { rememberNavigation } from './navigation';
import { session } from './orders.api';
import { directory, key, yuan } from './platform';
import { displaySettings, rememberPresentation } from './presentation';
import { rememberProducts } from './product-editor';
import { salePage } from './sales';

const site = z.object({
  version: z.int(),
  navigation: layout,
  brand: z.string(),
  announcement: z.string(),
  seoTitle: z.string(),
  seoDescription: z.string(),
  offers: z.array(
    z.object({
      sku: z.uuid(),
      version: z.int(),
      tags: z.array(z.string()),
      title: z.string(),
      published: z.boolean(),
      category: z.string(),
      featured: z.boolean(),
      description: z.string(),
    })
  ),
});
const agent = z.object({
  buyer: z.uuid(),
  email: z.string(),
  name: z.string(),
  suspended: z.boolean(),
  level: z.int(),
  extraLevels: z.int().min(0).max(31),
  shopLimit: z.int().min(0).max(100),
  shopsUsed: z.int().nonnegative(),
  allowPrivate: z.boolean().nullable(),
  allowPayment: z.boolean().nullable(),
  bps: z.number(),
  commission: z.string(),
  revenue: z.string(),
  recharged: z.string(),
});
const tier = z.object({
  level: z.int(),
  version: z.int(),
  enabled: z.boolean(),
  cents: z.string(),
  bps: z.number(),
  discountBps: z.number(),
});
const inventory = z.object({
  offers: z.array(catalog.shape.offers.element.extend({ version: z.int(), cost: z.string() })),
});

import { adminFunds } from './admin-finance';
export async function overview(signal?: AbortSignal): Promise<AdminOverview> {
  const token = session(),
    revision = getAuthRevision();
  const config = await api(site, token, '/manage/site', { signal });
  const policy = await getGuestPolicy(token, signal);
  const stock = await api(inventory, token, '/manage', { signal });
  const properties = new Map(config.offers.map((row) => [row.sku, row]));
  const { items, bootstrap, tree } = directory(
    stock.offers.map((row) => {
      const meta = properties.get(row.sku);
      if (!meta || meta.version !== row.version) throw new Error('STALE');
      return { ...row, ...meta };
    }),
    config.brand || 'AcctHub',
    config.announcement,
    config.navigation.sections
  );
  const orders = await salePage({}, signal);
  const { totals, ...funds } = await adminFunds(signal);
  const agents = await api(z.array(agent), token, '/manage/distribution', { signal });
  const shops = new Map<string, AdminOverview['agents'][number]['shops']>();
  if (agents.some((a) => a.shopsUsed > 0)) {
    const links = await branches(signal);
    for (const item of links.items) {
      const rows = shops.get(item.agent) ?? [];
      const url = item.domains.length
        ? `https://${item.domains[0]}`
        : links.origin === null
          ? null
          : `${links.origin || window.location.origin}/?shop=${encodeURIComponent(item.slug)}`;
      rows.push({ slug: item.slug, url, domains: item.domains });
      shops.set(item.agent, rows);
    }
  }
  const { levels } = await api(z.object({ levels: z.array(tier) }), token, '/tiers', { signal });
  const notices = await content(true, signal);
  const { config: notify_config } = await notifySettings();
  const { revision: prefVersion, settings } = await preferences(token);
  const { plugins } = await listPlugins(token);
  const popup = Object.fromEntries(
    Object.entries(settings)
      .filter(([k]) => k.startsWith('downline_popup_'))
      .map(([k, v]) => [k, String(v)])
  );
  if (revision !== getAuthRevision()) throw new Error('STALE');
  rememberNavigation({ revision: config.navigation.revision, sections: tree });
  const result: AdminOverview = {
    notify_config,
    stats: {
      total_orders: orders.total,
      total_gmv: yuan(String(BigInt(totals.sales) + BigInt(totals.tierIncome))),
      product_gmv: yuan(totals.sales),
      agent_upgrade_total: yuan(totals.tierIncome),
      total_products: items.length,
      total_agents: agents.length,
    },
    settings: {
      ...bootstrap.settings,
      announcement_banner: config.announcement,
      ...displaySettings(settings),

      ...popup,
      seo_title: config.seoTitle,
      seo_description: config.seoDescription,
    },
    groups: bootstrap.groups,
    categories: bootstrap.groups.flatMap((g) => g.categories),
    products: items.map((p, i) => ({
      ...p,
      guestPolicy: productPolicy(policy, p.slug),
      stock_mode: stock.offers[i].kind === 'card' ? 'cards' : 'manual_stock',
      manual_stock: p.available_stock,
      available_cards: stock.offers[i].kind === 'card' ? p.available_stock : 0,
      cost_price: yuan(stock.offers[i].cost),
      is_active: Number(properties.get(p.slug)?.published),
      is_featured: Number(p.is_featured),
    })),
    orders: orders.items,
    agents: agents.map((a) => ({
      id: key(a.buyer),
      owner_email: a.email,
      shopLimit: a.shopLimit,
      extraLevels: a.extraLevels,
      shopsUsed: a.shopsUsed,
      shops: shops.get(a.buyer) ?? [],
      brand_name: a.name,
      commission_rate: a.bps / 10000,
      total_recharged: yuan(a.recharged),
      total_revenue: yuan(a.revenue),
      total_commission: yuan(a.commission),
      tier_name: null,
      tier_id: a.level,
      allow_private_products_override: a.allowPrivate == null ? null : Number(a.allowPrivate),
      allow_own_payment_override: a.allowPayment == null ? null : Number(a.allowPayment),
      tier_discount_rate: null,
      status: a.suspended ? 'disabled' : 'active',
      markup_percent: 0,
    })),
    agent_tiers: levels.filter((t) => t.enabled).map((t) => displayLevel(t, settings)),
    ...funds,
    ...notices,
    payment_plugins: plugins,
  };
  rememberPresentation(config, prefVersion);
  rememberLevels(levels, prefVersion, settings);
  rememberProducts(
    result.products,
    stock.offers.map((o) => o.version),
    config.navigation.revision
  );
  return result;
}
