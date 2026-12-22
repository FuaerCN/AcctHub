import type { SupportedLocale } from '@shared/constants/enums';
import { type BundleItemRule, normalizeBundleItems, parseUtcDateTimeMs } from '@shared/domain/commerce-modes';
import { resolveLocalizedField } from '@shared/domain/i18n';
import { canBuyAtAgentPrice } from '@shared/domain/pricing';
import type {
  RestockSubscribeInput,
  StorefrontCheckoutPreviewDto,
  StorefrontCheckoutPreviewInput,
  ValidateCouponInput,
} from '@shared/index';
import type { Env, TenantContext } from '../../env';
import { timingSafeEqual } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { isEmailBlacklisted } from '../auth/auth.repo';
import { getAuthUser } from '../auth/auth.service';
import { resolveBundleStockAndTitlesBatch } from '../commerce/bundle.service';
import { resolveCheckoutCommerceContext } from '../commerce/commerce-checkout.helper';
import { loadRetailOrderProduct } from '../orders/orders.catalog';
import { resolveOrderPricing, resolveOrderPromoDeductionPreview } from '../orders/orders.pricing';
import { findActiveAgentByUserIdForOrder } from '../orders/orders.repo';
import { enrichProduct, type PreloadedProductMeta, preloadProductBatchMeta } from './storefront.enricher';
import {
  findActiveCouponByCode,
  findActiveProductByIdOrSlug,
  listActiveHelpArticlesRepo,
  listActiveProductsRepo,
  mapProductRowToSnake,
  upsertRestockSubscriptionRepo,
} from './storefront.repo';

function assertTenantActive(tenant: TenantContext): void {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
}

function assertStorefrontProductUnlocked(
  product: { accessPassword?: string | null },
  inputAccessCode?: string,
  req?: Request
): void {
  const requiredPwd = (product.accessPassword || '').trim();
  if (!requiredPwd) return;
  const headerCode = (req?.headers.get('X-Product-Access-Code') || '').trim();
  const provided = (inputAccessCode || headerCode).trim();
  if (!provided || !timingSafeEqual(provided, requiredPwd)) {
    throw Errors.forbidden('该商品受访问口令保护，请先输入正确口令解锁');
  }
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

function formatConciergeReasoning(
  locale: SupportedLocale,
  matched: boolean,
  prompt: string,
  count: number,
  totalBundle: number
): string {
  const total = totalBundle.toFixed(1);
  if (matched) {
    return {
      'zh-CN': `已根据你的意图「${prompt}」从实时库存中精选 ${count} 项高匹配席位，覆盖即用性与风控稳定性，合计约 ¥${total}。`,
      'zh-TW': `已根據你的意圖「${prompt}」從即時庫存中精選 ${count} 項高匹配席位，兼顧即用性與風控穩定性，合計約 ¥${total}。`,
      en: `Selected ${count} high-match offerings from live inventory for "${prompt}", balancing instant availability and risk stability (est. bundle ¥${total}).`,
      ja: `ご希望「${prompt}」に基づき、リアルタイム在庫から即利用性と安定性に優れた ${count} 件を厳選しました（合計 約 ¥${total}）。`,
      ko: `요청하신 "${prompt}" 의도에 맞춰 실시간 재고에서 즉시 사용성과 안정성이 검증된 ${count}개 상품을 엄선했습니다(합계 약 ¥${total}).`,
    }[locale];
  }
  return {
    'zh-CN': `为你精选了当前最受欢迎的 ${count} 项主力席位，点击任一项即可进入详情页查看完整规格与风控指引。`,
    'zh-TW': `為你精選了目前最受歡迎的 ${count} 項主力席位，點擊任一項即可進入詳情頁查看完整規格與風控指引。`,
    en: `Curated our ${count} most popular flagship offerings. Select any item to inspect full specifications and usage guidelines.`,
    ja: `現在もっとも人気の高い主力 ${count} 件を厳選しました。各アイテムをクリックすると詳細仕様と利用ガイドをご確認いただけます。`,
    ko: `현재 가장 인기 있는 주력 상품 ${count}개를 엄선했습니다. 항목을 클릭하면 상세 규격과 이용 가이드를 확인할 수 있습니다.`,
  }[locale];
}

/** 智能导购意图匹配推荐（自动过滤隐藏与口令保护商品，防止未解锁商品被导购泄露） */
export async function matchConciergeProducts(
  env: Env,
  tenant: TenantContext,
  prompt: string,
  locale: SupportedLocale = 'zh-CN'
) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const lower = prompt.toLowerCase();

  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(ownerAgentId > 0 && tenant.capabilities?.allow_private_products);
  const [rawRows, preloaded] = await Promise.all([
    listActiveProductsRepo(db, { orderBySalesOnly: true, ownerAgentId, includePrivate }),
    preloadProductBatchMeta(env, tenant),
  ]);

  const visibleRaw = rawRows.filter((row) => {
    const ov = preloaded.overridesByProduct.get(Number(row.id));
    if (ov?.is_listed === 0) return false;
    if ((row.accessPassword || '').trim()) return false;
    return true;
  });
  await attachPreloadedBundleInfo(db, visibleRaw, preloaded);

  const all = await Promise.all(
    visibleRaw.map((r) =>
      enrichProduct(env, mapProductRowToSnake(r), tenant, preloaded.baseAgentDiscount, preloaded)
    )
  );

  const scored = all.map((p) => {
    let score = 0;
    const localizedTitle = resolveLocalizedField({
      locale,
      baseZh: p.title,
      legacyEn: p.title_en,
      translationsJson: p.translations_json,
      field: 'title',
    });
    const text =
      `${p.title} ${p.title_en || ''} ${localizedTitle} ${p.subtitle} ${p.tags.join(' ')} ${p.slug}`.toLowerCase();
    const rules: Array<[RegExp, boolean, number]> = [
      [
        /代码|编程|开发|cursor|claude|code|ide/,
        text.includes('claude') || text.includes('cursor') || text.includes('api'),
        5,
      ],
      [
        /画图|设计|视频|midjourney|创意|veo|gemini/,
        text.includes('midjourney') || text.includes('gemini') || text.includes('设计'),
        5,
      ],
      [/api|中转|key|token|额度|算力/, text.includes('api') || p.delivery_type === 'api_key', 6],
      [/看剧|电影|流媒体|netflix|音乐|娱乐|4k/, text.includes('netflix') || text.includes('4k'), 6],
      [
        /团队|企业|公司|批量|代充/,
        text.includes('企业') || text.includes('team') || text.includes('批量'),
        5,
      ],
      [/便宜|省钱|拼车|车位|合租/, p.stock_mode === 'seats' || p.price <= 60, 4],
    ];
    for (const [re, hit, pts] of rules) if (re.test(lower) && hit) score += pts;
    for (const token of lower.split(/[\s,，+、]+/).filter((t) => t.length >= 2)) {
      if (text.includes(token)) score += 3;
    }
    return { p, score };
  });

  const matched = scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.p);

  const recommended = matched.length > 0 ? matched : all.filter((p) => p.is_featured).slice(0, 3);
  const totalBundle = recommended.reduce((sum, item) => sum + item.price, 0);

  return {
    prompt,
    reasoning: formatConciergeReasoning(locale, matched.length > 0, prompt, recommended.length, totalBundle),
    items: recommended,
  };
}

/** 查询当前站点启用中的帮助中心文档（分站按 inherit_platform_help 决定是否继承平台通用文章） */
export async function listHelpArticles(env: Env, tenant: TenantContext) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const inheritPlatform = tenant.capabilities?.inherit_platform_help !== false;
  const articles = await listActiveHelpArticlesRepo(db, ownerAgentId, inheritPlatform);
  return { articles };
}

/** 结账页优惠券预检与折后试算（严格按当前租户隔离、强制口令商品解锁校验与 UTC 过期时间判定） */
export async function validateCheckoutCoupon(
  env: Env,
  req: Request,
  tenant: TenantContext,
  input: ValidateCouponInput
) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const code = input.code.trim().toUpperCase();
  const subtotal = Number(input.subtotal || 0);
  const tenantAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : null;
  const ownerAgentId = tenantAgentId ?? 0;

  const coupon = await findActiveCouponByCode(db, code, ownerAgentId);
  if (!coupon) throw Errors.notFound('优惠券不存在或已失效');

  if (input.product_id && input.product_id > 0) {
    const user = await getAuthUser(req, env, tenant);
    const qty = Math.max(1, Number(input.quantity || 1));
    const groupBuyMode =
      input.group_buy_mode === 'start' || input.group_buy_mode === 'join' ? input.group_buy_mode : undefined;
    const groupBuyCode = groupBuyMode === 'join' ? input.group_buy_code?.trim() || undefined : undefined;
    const { product, specs, selectedSpec } = await loadRetailOrderProduct(
      db,
      tenantAgentId,
      { product_id: input.product_id, spec_id: input.spec_id },
      { skipCustomFieldValidation: true }
    );
    assertStorefrontProductUnlocked(product, input.access_code, req);
    const commerce = await resolveCheckoutCommerceContext(db, {
      siteAgentId: ownerAgentId,
      product,
      specId: selectedSpec.id,
      qty,
      user,
      groupBuyMode,
      groupBuyCode,
      selectedCardId: input.selected_card_id,
    });
    const pricing = await resolveOrderPricing(env, db, {
      tenant,
      user,
      productId: product.id,
      selectedSpec,
      specsCount: specs.length,
      qty,
      couponCode: code,
      tierPricingJson: product.tierPricingJson,
      productCostPrice: product.costPrice,
      productOwnerAgentId: product.ownerAgentId,
      baseProductPrice: product.basePrice,
      flashSaleActivePrice: commerce.flashSalePrice,
      groupBuyUnitPrice: commerce.groupBuyUnitPrice,
      memberPrice: product.memberPrice,
      extraSelectFee: commerce.cardSelectFee,
    });
    const promoPreview = resolveOrderPromoDeductionPreview({
      user,
      usePromoBalance: Boolean(input.use_promo_balance),
      payableAmount: pricing.totalAmount,
      productOwnerAgentId: product.ownerAgentId,
      tenantAgentId,
      buyerAgentForWholesale: pricing.buyerAgentForWholesale,
      sellerCostFloor: pricing.sellerCostFloor,
    });
    return {
      ok: true,
      coupon: {
        code: coupon.code,
        name: coupon.name,
        discount_type: coupon.discountType,
        discount_value: coupon.discountValue,
        min_order_amount: coupon.minOrderAmount,
      },
      discount_amount: pricing.couponDiscount,
      final_amount: promoPreview.netTotalAmount,
    };
  }

  const user = await getAuthUser(req, env, tenant);
  if (user?.role === 'agent') {
    const buyerAgent = await findActiveAgentByUserIdForOrder(db, user.id);
    if (buyerAgent && canBuyAtAgentPrice(tenantAgentId, buyerAgent)) {
      throw Errors.validation('代理批发拿货价订单不支持叠加使用零售优惠券');
    }
  }
  if (coupon.maxUses > 0 && coupon.usedCount >= coupon.maxUses) {
    throw Errors.validation('该优惠券已被领完');
  }
  if (coupon.expiresAt) {
    const expiresAtTs = parseUtcDateTimeMs(coupon.expiresAt);
    if (!Number.isFinite(expiresAtTs) || expiresAtTs < Date.now()) {
      throw Errors.validation('该优惠券已过期');
    }
  }
  if (subtotal > 0 && subtotal < coupon.minOrderAmount) {
    throw Errors.validation(`需满 ¥${coupon.minOrderAmount} 才可使用此优惠券`);
  }

  const discount =
    coupon.discountType === 'percent'
      ? Number(((subtotal * Math.min(90, Math.max(1, Number(coupon.discountValue || 0)))) / 100).toFixed(2))
      : subtotal > 0
        ? Number(
            Math.min(Math.max(0, subtotal - 0.01), Math.max(0, Number(coupon.discountValue || 0))).toFixed(2)
          )
        : Number(Math.max(0, Number(coupon.discountValue || 0)).toFixed(2));
  if (subtotal > 0 && discount < 0.01) {
    throw Errors.validation('当前订单金额过低，该优惠券无法产生有效抵扣');
  }

  return {
    ok: true,
    coupon: {
      code: coupon.code,
      name: coupon.name,
      discount_type: coupon.discountType,
      discount_value: coupon.discountValue,
      min_order_amount: coupon.minOrderAmount,
    },
    discount_amount: discount,
    final_amount: Math.max(0.01, Number((subtotal - discount).toFixed(2))),
  };
}

/** 结账页只读同源价格试算（强制口令商品校验、精准计算优惠券截断与推广金可抵扣上限，严禁泄露底价） */
export async function previewStorefrontCheckout(
  env: Env,
  req: Request,
  tenant: TenantContext,
  input: StorefrontCheckoutPreviewInput
): Promise<StorefrontCheckoutPreviewDto> {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  const tenantAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : null;
  const ownerAgentId = tenantAgentId ?? 0;
  const user = await getAuthUser(req, env, tenant);
  const qty = Math.max(1, Number(input.quantity || 1));
  const groupBuyMode =
    input.group_buy_mode === 'start' || input.group_buy_mode === 'join' ? input.group_buy_mode : undefined;
  const groupBuyCode = groupBuyMode === 'join' ? input.group_buy_code?.trim() || undefined : undefined;

  const { product, specs, selectedSpec } = await loadRetailOrderProduct(
    db,
    tenantAgentId,
    { product_id: input.product_id, spec_id: input.spec_id },
    { skipCustomFieldValidation: true }
  );
  assertStorefrontProductUnlocked(product, input.access_code, req);
  const commerce = await resolveCheckoutCommerceContext(db, {
    siteAgentId: ownerAgentId,
    product,
    specId: selectedSpec.id,
    qty,
    user,
    groupBuyMode,
    groupBuyCode,
    selectedCardId: input.selected_card_id,
  });

  const buildPricingParams = (couponCode?: string) => ({
    tenant,
    user,
    productId: product.id,
    selectedSpec,
    specsCount: specs.length,
    qty,
    couponCode,
    tierPricingJson: product.tierPricingJson,
    productCostPrice: product.costPrice,
    productOwnerAgentId: product.ownerAgentId,
    baseProductPrice: product.basePrice,
    flashSaleActivePrice: commerce.flashSalePrice,
    groupBuyUnitPrice: commerce.groupBuyUnitPrice,
    memberPrice: product.memberPrice,
    extraSelectFee: commerce.cardSelectFee,
  });

  const trimmedCoupon = (input.coupon_code || '').trim();
  let pricing: Awaited<ReturnType<typeof resolveOrderPricing>>;
  let couponValid = false;
  let couponError: string | undefined;

  if (trimmedCoupon) {
    try {
      pricing = await resolveOrderPricing(env, db, buildPricingParams(trimmedCoupon));
      couponValid = true;
    } catch (err) {
      couponError = err instanceof Error ? err.message : '优惠券不可用';
      pricing = await resolveOrderPricing(env, db, buildPricingParams(undefined));
    }
  } else {
    pricing = await resolveOrderPricing(env, db, buildPricingParams(undefined));
  }

  const subtotal = Number((pricing.unitPrice * qty + commerce.cardSelectFee).toFixed(2));
  const promoPreview = resolveOrderPromoDeductionPreview({
    user,
    usePromoBalance: input.use_promo_balance,
    payableAmount: pricing.totalAmount,
    productOwnerAgentId: product.ownerAgentId,
    tenantAgentId,
    buyerAgentForWholesale: pricing.buyerAgentForWholesale,
    sellerCostFloor: pricing.sellerCostFloor,
  });

  return {
    unit_price: pricing.unitPrice,
    subtotal,
    coupon_discount: pricing.couponDiscount,
    coupon_valid: couponValid,
    ...(couponError ? { coupon_error: couponError } : {}),
    promo_used_amount: promoPreview.promoUsedAmount,
    total_amount: promoPreview.netTotalAmount,
  };
}

/** 登记缺货商品到货提醒订阅（按请求语种返回本地化商品标题与回执文案） */
export async function subscribeRestockAlert(
  env: Env,
  tenant: TenantContext,
  input: RestockSubscribeInput,
  locale: SupportedLocale = 'zh-CN'
) {
  assertTenantActive(tenant);
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, input.email)) {
    throw Errors.forbidden('该邮箱已被列入平台黑名单，无法登记到货提醒');
  }
  const siteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(siteAgentId > 0 && tenant.capabilities?.allow_private_products);
  const prod = await findActiveProductByIdOrSlug(db, String(input.product_id), siteAgentId, includePrivate);
  if (!prod) throw Errors.notFound('商品不存在');
  await upsertRestockSubscriptionRepo(db, {
    siteAgentId,
    productId: prod.id,
    specId: input.spec_id,
    email: input.email.toLowerCase(),
  });
  const localizedTitle =
    resolveLocalizedField({
      locale,
      baseZh: prod.title,
      legacyEn: prod.titleEn,
      translationsJson: prod.translationsJson,
      field: 'title',
    }) || prod.title;
  const message = {
    'zh-CN': `已为「${localizedTitle}」登记到货提醒，补货后将第一时间通知您！`,
    'zh-TW': `已為「${localizedTitle}」登記到貨提醒，補貨後將第一時間通知您！`,
    en: `Restock alert registered for "${localizedTitle}". We will notify you as soon as inventory returns.`,
    ja: `「${localizedTitle}」の入荷通知を登録しました。再入荷次第すぐにお知らせいたします。`,
    ko: `"${localizedTitle}" 재입고 알림이 등록되었습니다. 재고가 보충되면 즉시 알려드리겠습니다.`,
  }[locale];
  return { ok: true, message };
}
