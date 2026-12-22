import { type BundleItemRule, normalizeBundleItems } from '@shared/domain/commerce-modes';
import {
  MAX_TOPUP_AMOUNT,
  parseCdkPurchaseConfig,
  parseMinTopupAmount,
  parsePaymentFeeRatePct,
} from '@shared/domain/payment-plugin-settings';
import type { StorefrontProductsQuery } from '@shared/index';
import { type Env, getRegistrationWelcomeCredit, type TenantContext } from '../../env';
import { timingSafeEqual } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { isSiteMailAutoDeliveryReady } from '../../infra/mail';
import { loadAffiliateConfigRepo } from '../account/affiliate.repo';
import { resolveBundleStockAndTitlesBatch } from '../commerce/bundle.service';
import { listProductOpenGroupBuys } from '../commerce/group-buy.service';
import { listPublicOAuthProviders } from '../oauth/oauth.service';
import { loadCachedFxSnapshot } from '../payment/payment.fx';
import { listEnabledTenantPaymentMethods } from '../payment/tenant-payment.service';
import { sanitizePublicTenant } from '../tenant/tenant.service';
import { getTenantSettingsMapRepo } from '../tenant/tenant-settings.repo';
import { enrichProduct, type PreloadedProductMeta, preloadProductBatchMeta } from './storefront.enricher';
import {
  findActiveProductByIdOrSlug,
  findCategoryIdBySlug,
  findCategorySummaryById,
  listActiveProductsRepo,
  loadAgentHiddenProductIds,
  loadAgentProductOverrides,
  loadAvailableCardCountsBySpec,
  loadHealthyUpstreamStockMapsRepo,
  loadStorefrontBootstrapData,
  mapProductRowToSnake,
} from './storefront.repo';

export {
  listHelpArticles,
  matchConciergeProducts,
  previewStorefrontCheckout,
  subscribeRestockAlert,
  validateCheckoutCoupon,
} from './storefront.checkout.service';

function assertTenantActive(tenant: TenantContext): void {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
}

async function attachPreloadedBundleInfo(
  db: ReturnType<typeof createDb>,
  visibleRaw: Array<{ id: number; bundleItemsJson: string }>,
  preloaded: PreloadedProductMeta
): Promise<void> {
  const bundlesByProductId = new Map<number, BundleItemRule[]>();
  for (const row of visibleRaw) {
    const items = normalizeBundleItems(row.bundleItemsJson);
    if (items.length > 0) {
      bundlesByProductId.set(Number(row.id), items);
    }
  }
  if (bundlesByProductId.size > 0) {
    preloaded.bundleInfoByProduct = await resolveBundleStockAndTitlesBatch(db, bundlesByProductId);
  }
}

const HIDDEN_PUBLIC_KEYS = new Set([
  'agent_signup_platform_fee_pct',
  'agent_withdrawal_fee_pct',
  'saas_cname_target',
  'neutral_base_domain',
]);
const HIDDEN_PUBLIC_PREFIXES = ['ai_', 'cf_saas_', 'notify_', 'downline_popup_', 'risk_', 'oauth_'];

function filterPublicSettings(
  rows: Array<{ key: string; value: string }>,
  tenant: TenantContext
): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const r of rows) {
    if (HIDDEN_PUBLIC_KEYS.has(r.key) || HIDDEN_PUBLIC_PREFIXES.some((p) => r.key.startsWith(p))) continue;
    settings[r.key] = r.value;
  }

  if (tenant.isSubAgent) {
    if (tenant.brandName) settings.brand_name = tenant.brandName;
    if (tenant.brandTagline) {
      settings.brand_tagline = tenant.brandTagline;
      settings.brand_tagline_en = tenant.brandTagline;
    }
    if (tenant.supportLabel) settings.support_label = tenant.supportLabel;
    if (tenant.supportUrl) settings.support_url = tenant.supportUrl;
    if (tenant.supportNote) settings.support_note = tenant.supportNote;
    Object.assign(settings, {
      support_media_json: tenant.supportMediaJson || '[]',
      support_links_json: tenant.supportLinksJson || '[]',
      announcement_banner: tenant.announcementBanner || '',
      ticker_enabled: tenant.tickerEnabled === false ? 'false' : 'true',
      ticker_mode: tenant.tickerMode || 'vertical',
      ticker_include_notices: tenant.tickerIncludeNotices === false ? 'false' : 'true',
      popup_enabled: tenant.popupEnabled ? 'true' : 'false',
      popup_title: tenant.popupTitle || '',
      popup_content: tenant.popupContent || '',
      popup_frequency: tenant.popupFrequency || 'once_per_day',
      popup_version: `agent_${tenant.agentId}_${tenant.popupVersion || '1'}`,
    });
  }
  return settings;
}

/** 获取前台初始化数据（租户品牌、分类分组、商品计数、公告与启用支付通道） */
export async function getStorefrontBootstrap(env: Env, tenant: TenantContext) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(ownerAgentId > 0 && tenant.capabilities?.allow_private_products);

  const [hiddenIdsSet, data, mailDeliveryEnabled, affCfg, tenantCustomSettings, oauthData, fxSnap] =
    await Promise.all([
      tenant.isSubAgent && tenant.agentId
        ? loadAgentHiddenProductIds(db, tenant.agentId)
        : Promise.resolve(new Set<number>()),
      loadStorefrontBootstrapData(db, ownerAgentId, includePrivate),
      isSiteMailAutoDeliveryReady(env, ownerAgentId),
      loadAffiliateConfigRepo(db, ownerAgentId),
      ownerAgentId > 0
        ? getTenantSettingsMapRepo(db, ownerAgentId, ['header_links_json'])
        : Promise.resolve(new Map<string, string>()),
      listPublicOAuthProviders(env, tenant),
      loadCachedFxSnapshot(env).catch(() => null),
    ]);

  const settings = filterPublicSettings(data.settingsRows, tenant);
  if (ownerAgentId > 0) {
    settings.header_links_json = tenantCustomSettings.get('header_links_json') || '[]';
  }
  settings.affiliate_enabled = affCfg.enabled ? '1' : '0';
  settings.affiliate_commission_rate = String(affCfg.commissionRate);
  settings.affiliate_min_order_amount = String(affCfg.minOrderAmount);
  settings.affiliate_max_reward = String(affCfg.maxReward);
  const visibleProducts = data.activeProductsRows.filter((p) => !hiddenIdsSet.has(Number(p.id)));
  const countMap = new Map<number, number>();
  let featuredCount = 0;
  for (const p of visibleProducts) {
    countMap.set(p.categoryId, (countMap.get(p.categoryId) ?? 0) + 1);
    if (p.isFeatured) featuredCount++;
  }

  const groupedCategories = data.groupsRows.map((g) => ({
    id: g.id,
    slug: g.slug,
    name: g.name,
    name_en: g.nameEn,
    sort_order: g.sortOrder,
    is_collapsible: g.isCollapsible,
    is_active: g.isActive,
    created_at: g.createdAt,
    categories: data.categoriesRows
      .filter((cat) => Number(cat.groupId) === Number(g.id))
      .map((cat) => ({
        id: cat.id,
        group_id: cat.groupId,
        parent_id: cat.parentId,
        slug: cat.slug,
        name: cat.name,
        name_en: cat.nameEn,
        icon: cat.icon,
        badge_text: cat.badgeText,
        schema_type: cat.schemaType,
        config_json: cat.configJson,
        sort_order: cat.sortOrder,
        is_active: cat.isActive,
        created_at: cat.createdAt,
        product_count: countMap.get(Number(cat.id)) ?? 0,
      })),
  }));

  const mappedAnnouncements = data.announcementsRows.map((a) => ({
    id: a.id,
    owner_agent_id: a.ownerAgentId,
    audience: a.audience,
    title: a.title,
    title_en: a.titleEn,
    content: a.content,
    content_en: a.contentEn,
    translations_json: a.translationsJson,
    level: a.level,
    is_pinned: a.isPinned,
    is_active: a.isActive,
    created_at: a.createdAt,
  }));

  const tenantOwnPayments =
    ownerAgentId > 0 && tenant.capabilities?.allow_own_payment
      ? await listEnabledTenantPaymentMethods(db, ownerAgentId)
      : [];
  const platformPayments = data.paymentRows.map(({ configJson, ...m }) => ({
    ...m,
    fee_rate_pct: parsePaymentFeeRatePct(configJson),
  }));

  const cdkCfg = parseCdkPurchaseConfig(data.balanceConfigJson);
  const usdCny = Number(fxSnap?.usd_cny || 7.25);
  const safeUsdCny = Number.isFinite(usdCny) && usdCny > 1 ? usdCny : 7.25;
  return {
    tenant: sanitizePublicTenant(tenant),
    settings,
    groups: groupedCategories,
    counts: { featured: featuredCount, all: visibleProducts.length },
    announcements: mappedAnnouncements,
    payment_methods: platformPayments,
    tenant_payment_methods: tenantOwnPayments,
    recharge: {
      min_topup: parseMinTopupAmount(data.balanceConfigJson),
      max_topup: MAX_TOPUP_AMOUNT,
      cdk_purchase_url: cdkCfg.url,
      cdk_purchase_label: cdkCfg.label,
    },
    registration: { welcome_credit: getRegistrationWelcomeCredit(env) },
    mail_delivery_enabled: mailDeliveryEnabled,
    oauth_providers: oauthData.providers,
    fx_rates: {
      base: 'CNY' as const,
      updated_at: fxSnap?.updated_at || new Date().toISOString(),
      rates: {
        CNY: 1,
        USD: Number((1 / safeUsdCny).toFixed(4)),
        HKD: Number((7.8 / safeUsdCny).toFixed(4)),
        JPY: Number((154 / safeUsdCny).toFixed(2)),
        KRW: Number((1380 / safeUsdCny).toFixed(2)),
      },
    },
    security: {
      turnstile_enabled: Boolean((env.TURNSTILE_SECRET || '').trim()),
      turnstile_site_key: env.TURNSTILE_SITE_KEY || '',
    },
  };
}

/** 按分类/关键字/标签查询前台在售商品列表 */
export async function listStorefrontProducts(
  env: Env,
  tenant: TenantContext,
  query: StorefrontProductsQuery
) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const category = (query.category || '').trim().toLowerCase() || 'featured';
  const q = (query.q || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const tag = (query.tag || '').trim();

  let categoryId: number | undefined;
  if (category !== 'featured' && category !== 'all') {
    const foundId = await findCategoryIdBySlug(db, category);
    if (foundId !== null) categoryId = foundId;
  }

  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(ownerAgentId > 0 && tenant.capabilities?.allow_private_products);
  const [rawRows, preloaded] = await Promise.all([
    listActiveProductsRepo(db, {
      featuredOnly: category === 'featured',
      categoryId,
      ownerAgentId,
      includePrivate,
    }),
    preloadProductBatchMeta(env, tenant),
  ]);

  const visibleRaw = rawRows.filter((row) => {
    const ov = preloaded.overridesByProduct.get(Number(row.id));
    return ov?.is_listed !== 0;
  });
  await attachPreloadedBundleInfo(db, visibleRaw, preloaded);

  let items = await Promise.all(
    visibleRaw.map((row) =>
      enrichProduct(env, mapProductRowToSnake(row), tenant, preloaded.baseAgentDiscount, preloaded)
    )
  );

  if (q) {
    items = items.filter((item) => {
      const hay =
        `${item.title} ${item.title_en} ${item.subtitle} ${item.tags.join(' ')} ${item.slug}`.toLowerCase();
      return hay.includes(q);
    });
  }
  if (tag) {
    items = items.filter((item) => item.tags.includes(tag));
  }

  return { tenant: sanitizePublicTenant(tenant), items };
}

/** 获取单个商品详情与分规格实时库存（口令未解锁前完整脱敏规格、库存、阶梯成本与秒杀/拼团信息） */
export async function getStorefrontProductDetail(
  env: Env,
  tenant: TenantContext,
  idOrSlug: string,
  accessCode = ''
) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(ownerAgentId > 0 && tenant.capabilities?.allow_private_products);
  const row = await findActiveProductByIdOrSlug(db, idOrSlug, ownerAgentId, includePrivate);
  if (!row) {
    throw Errors.notFound('商品不存在或已下架');
  }

  if (tenant.isSubAgent && tenant.agentId) {
    const overrides = await loadAgentProductOverrides(db, tenant.agentId, row.id);
    if (overrides[0] && overrides[0].is_listed === 0) {
      throw Errors.notFound('该商品在当前店铺已下架');
    }
  }

  const requiredPwd = (row.accessPassword || '').trim();
  const trimmedCode = accessCode.trim();
  const accessLocked = Boolean(requiredPwd) && (!trimmedCode || !timingSafeEqual(trimmedCode, requiredPwd));

  const upMaps = await loadHealthyUpstreamStockMapsRepo(db, env);
  const product = await enrichProduct(env, mapProductRowToSnake(row), tenant, undefined, undefined, upMaps);

  const [cat, localBySpec, groupBuyData] = await Promise.all([
    findCategorySummaryById(db, product.category_id),
    !accessLocked && product.stock_mode === 'cards' && product.bundle_items.length === 0
      ? loadAvailableCardCountsBySpec(db, product.id)
      : Promise.resolve(new Map<string, number>()),
    !accessLocked && product.group_buy.enabled
      ? listProductOpenGroupBuys(env, tenant, String(product.id))
      : Promise.resolve({ sessions: [] }),
  ]);

  if (accessLocked) {
    return {
      tenant: sanitizePublicTenant(tenant),
      access_locked: true,
      open_group_buys: [],
      product: {
        ...product,
        available_stock: 0,
        stock_label: '',
        seat_total: 0,
        seat_used: 0,
        sales_count: 0,
        wholesale_price: product.price,
        member_price: null,
        pre_flash_price: undefined,
        summary_markdown: '',
        detail_markdown: '',
        risk_notice: '',
        faq: [],
        custom_fields: [],
        specs: [],
        tier_pricing: [],
        bulk_tier_unit_prices: undefined,
        bundle_items: [],
        flash_sale: {
          enabled: false,
          status: 'none' as const,
          price: null,
          start_at: '',
          end_at: '',
          limit: 0,
          sold: 0,
          remaining: null,
        },
        group_buy: {
          enabled: false,
          size: 2,
          price: null,
          hours: 24,
        },
        category: cat,
        spec_stock: {},
      },
    };
  }

  const specStock: Record<string, number> = {};
  const specList = product.specs.length > 0 ? product.specs : [{ id: 'default' }];
  for (const s of specList) {
    if (product.bundle_items.length > 0) {
      specStock[s.id] = product.available_stock;
      continue;
    }
    const localCnt =
      product.stock_mode === 'cards'
        ? (localBySpec.get(s.id) ?? (specList.length <= 1 ? (localBySpec.get('default') ?? 0) : 0))
        : product.available_stock;
    const upCnt =
      upMaps.byProductSpec.get(`${product.id}:${s.id}`) ??
      upMaps.byProductSpec.get(`${product.id}:default`) ??
      upMaps.byProductSpec.get(`${product.id}:upstream_std`) ??
      0;
    if (upMaps.upstreamOnlyProducts.has(product.id)) {
      specStock[s.id] = upCnt;
    } else if (product.stock_mode === 'cards') {
      specStock[s.id] = localCnt + upCnt;
    } else {
      specStock[s.id] = Math.max(localCnt, upCnt);
    }
  }

  return {
    tenant: sanitizePublicTenant(tenant),
    access_locked: false,
    open_group_buys: groupBuyData.sessions,
    product: {
      ...product,
      category: cat,
      spec_stock: specStock,
    },
  };
}
