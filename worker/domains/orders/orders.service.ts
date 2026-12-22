import { type CreateOrderInput, evaluateOrderWarranty } from '@shared/index';
import type { OrderRow } from '../../db/schema/index';
import type { Env, TenantContext } from '../../env';
import { hashPassword } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { bumpEdgeCacheVersion, getClientIp } from '../../infra/security';
import { isEmailBlacklisted } from '../auth/auth.repo';
import { getAuthUser } from '../auth/auth.service';
import {
  checkOrderAvailabilityWithBundle,
  resolveCheckoutCommerceContext,
} from '../commerce/commerce-checkout.helper';
import { isAsyncPaymentProvider } from '../payment/payment.gateway';
import { assertOrderCreationAllowed } from '../risk/risk.service';
import { loadRetailOrderProduct } from './orders.catalog';
import {
  assertGuestCheckoutAllowed,
  assertRetailPaymentMethodAvailable,
  prepareCheckoutInput,
  recoverCheckout,
} from './orders.checkout';
import { executeInstantRetailOrder } from './orders.instant';
import { resolveOrderPricing, resolveOrderPromoDeductionPreview } from './orders.pricing';
import {
  applyOrderPromoDiscount,
  claimRetailOrderSlotWithIdem,
  createPendingAsyncGatewayOrder,
} from './orders.promo';
import { findIdempotentOrder, releaseAbortedOrderSlotRepo } from './orders.repo';
import { assertProductPurchaseRules, resolveChannelPaymentFee } from './orders.risk-fee';
import { requestImmediateOrderAbort } from './orders.wallet.repo';

export { lookupRetailOrders } from './orders.lookup.service';

/** 创建零售或分站订单（先抢占订单槽位再动用资金与库存 + 原子 CAS 防并发双花） */
export async function createRetailOrder(
  env: Env,
  req: Request,
  tenant: TenantContext,
  body: CreateOrderInput,
  scheduleBackground?: (p: Promise<unknown>) => void
) {
  void scheduleBackground;
  const user = await getAuthUser(req, env, tenant);
  const db = createDb(env.DB);
  const { email, qty, idemKey, queryPassword, paymentMethod, checkoutSecretHash, checkoutPayloadHash } =
    await prepareCheckoutInput(body, user);
  const tenantAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : null;
  const currentSiteAgentId = tenantAgentId ?? 0;
  const recover = (order: OrderRow) =>
    recoverCheckout(env, db, order, user, checkoutSecretHash, currentSiteAgentId, {
      payloadHash: checkoutPayloadHash,
      password: queryPassword,
    });

  const duplicate = idemKey ? await findIdempotentOrder(db, idemKey, email, tenantAgentId) : null;
  if (duplicate) return recover(duplicate);

  if (tenant.isSuspended) {
    throw Errors.forbidden('当前代理分站已暂停营业，暂时无法创建新订单');
  }
  const buyerIp = getClientIp(req, env);
  if (await isEmailBlacklisted(db, email)) {
    throw Errors.forbidden('该邮箱已被列入平台黑名单，禁止下单购买');
  }
  await assertOrderCreationAllowed(env, db, { buyerIp, email });
  if (!user) {
    await assertGuestCheckoutAllowed(
      env,
      req,
      currentSiteAgentId,
      body['cf-turnstile-response'] || body.turnstile_token
    );
  }

  const prechecked = !tenantAgentId
    ? await assertRetailPaymentMethodAvailable(env, db, paymentMethod, tenant, 0)
    : null;
  const { product, specs, selectedSpec, effectiveProductTitle } = await loadRetailOrderProduct(
    db,
    tenantAgentId,
    body
  );
  assertProductPurchaseRules(product, qty, user, body.access_code);
  const { paymentOwnerAgentId, settlementMode } =
    prechecked ??
    (await assertRetailPaymentMethodAvailable(env, db, paymentMethod, tenant, product.ownerAgentId));
  const commerce = await resolveCheckoutCommerceContext(db, {
    siteAgentId: currentSiteAgentId,
    product,
    specId: selectedSpec.id,
    qty,
    user,
    email,
    buyerIp,
    settlementMode,
    groupBuyMode: body.group_buy_mode,
    groupBuyCode: body.group_buy_code,
    selectedCardId: body.selected_card_id,
  });
  if (commerce.groupBuyMode && (product.ownerAgentId > 0 || settlementMode === 'tenant_direct_collect')) {
    throw Errors.forbidden('分站私有或自有直收通道商品不支持拼团合租');
  }

  const pricing = await resolveOrderPricing(env, db, {
    tenant,
    user,
    productId: body.product_id,
    selectedSpec,
    specsCount: specs.length,
    qty,
    couponCode: body.coupon_code,
    tierPricingJson: product.tierPricingJson,
    productCostPrice: product.costPrice,
    productOwnerAgentId: product.ownerAgentId,
    baseProductPrice: product.basePrice,
    flashSaleActivePrice: commerce.flashSalePrice,
    groupBuyUnitPrice: commerce.groupBuyUnitPrice,
    memberPrice: product.memberPrice,
    extraSelectFee: commerce.cardSelectFee,
  });
  const {
    unitPrice,
    discountAmount,
    couponCodeApplied,
    couponDiscount,
    couponIdClaimed,
    buyerAgentForWholesale,
  } = pricing;

  const stockMode = product.stockMode || 'cards';
  const deliveryType = product.deliveryType || 'auto';
  const availability = await checkOrderAvailabilityWithBundle(env, db, {
    product,
    selectedSpec,
    specsCount: specs.length,
    qty,
    bundleItems: commerce.bundleItems,
  });
  if (!availability.available) {
    throw Errors.conflict(availability.errorMessage || '当前库存不足');
  }

  const reqOrigin = new URL(req.url).origin;
  const lookupUrl = new URL('/orders', reqOrigin);
  const orderWarranty = evaluateOrderWarranty(new Date().toISOString(), {
    warranty_type: product.warrantyType,
    warranty_days: product.warrantyDays,
    warranty_summary: product.warrantySummary,
  });

  const slotRes = await claimRetailOrderSlotWithIdem(db, {
    user,
    tenantAgentId,
    tenantSlug: tenant.slug,
    lookupUrl: lookupUrl.toString(),
    email,
    queryPasswordHash: queryPassword ? await hashPassword(queryPassword) : null,
    checkoutSecretHash,
    checkoutPayloadHash,
    productId: body.product_id,
    productOwnerAgentId: product.ownerAgentId,
    settlementMode,
    effectiveProductTitle,
    specId: selectedSpec.id,
    specName: selectedSpec.name,
    qty,
    unitPrice,
    totalAmount: pricing.totalAmount,
    discountAmount,
    couponCodeApplied,
    couponDiscount,
    paymentMethod,
    buyerIp,
    customInputs: body.custom_inputs || {},
    idemKey,
    orderWarranty,
  });
  if (!slotRes) {
    const order = await findIdempotentOrder(db, idemKey, email, tenantAgentId);
    if (order) return recover(order);
    throw Errors.conflict('本次结账仍在处理，请稍候重试');
  }
  const { orderNo, publicNo } = slotRes;

  let promoUsedAmount = 0;
  let totalAmount = pricing.totalAmount;
  const { maxDeductibleAmount } = resolveOrderPromoDeductionPreview({
    user,
    usePromoBalance: body.use_promo_balance,
    payableAmount: pricing.totalAmount,
    productOwnerAgentId: product.ownerAgentId,
    settlementMode,
    tenantAgentId,
    buyerAgentForWholesale,
    sellerCostFloor: pricing.sellerCostFloor,
  });
  try {
    const promoRes = await applyOrderPromoDiscount(db, {
      user,
      usePromoBalance: body.use_promo_balance,
      payableAmount: pricing.totalAmount,
      maxDeductibleAmount,
      orderNo,
      productTitle: effectiveProductTitle,
    });
    promoUsedAmount = promoRes.promoUsedAmount;
    totalAmount = promoRes.netTotalAmount;
  } catch (err) {
    await requestImmediateOrderAbort(db, orderNo);
    await releaseAbortedOrderSlotRepo(db, orderNo, 'processing').catch(() => undefined);
    throw err;
  }

  if (totalAmount > 0 && isAsyncPaymentProvider(paymentMethod)) {
    const feeInfo = await resolveChannelPaymentFee(db, paymentMethod, paymentOwnerAgentId, totalAmount);
    const pendingRes = await createPendingAsyncGatewayOrder(env, db, {
      orderNo,
      publicNo,
      lookupUrl: lookupUrl.toString(),
      reqOrigin,
      user,
      currentSiteAgentId,
      paymentOwnerAgentId,
      settlementMode,
      paymentMethod,
      email,
      effectiveProductTitle,
      specName: selectedSpec.name,
      qty,
      unitPrice,
      totalAmount,
      paymentFeeAmount: feeInfo.feeAmount,
      discountAmount,
      couponCodeApplied,
      couponDiscount,
      promoUsedAmount,
      buyerWholesaleAgentId: commerce.groupBuyMode ? 0 : (buyerAgentForWholesale?.id ?? 0),
      fulfillment: {
        specId: selectedSpec.id,
        stockMode,
        deliveryType,
        upstreamOnly: availability.forceUpstreamOnly,
        mainUnitPrice:
          commerce.groupBuyMode && commerce.groupBuyUnitPrice && commerce.groupBuyUnitPrice > 0
            ? commerce.groupBuyUnitPrice
            : selectedSpec.price,
        isFlashSale: commerce.isFlashSaleActive,
        ...(commerce.isFlashSaleActive
          ? {
              flashSaleStartAt: product.flashSaleStartAt || '',
              flashSaleEndAt: product.flashSaleEndAt || '',
            }
          : {}),
        ...(couponIdClaimed !== null ? { couponId: couponIdClaimed } : {}),
        groupBuyMode: commerce.groupBuyMode,
        groupBuyCode: commerce.groupBuyCode,
        selectedCardId: commerce.selectedCardId ?? undefined,
      },
      orderWarranty,
    });
    if (commerce.selectedCardId) {
      bumpEdgeCacheVersion(
        product.ownerAgentId > 0
          ? { scope: 'catalog', tenantAgentId: product.ownerAgentId }
          : { scope: 'catalog' }
      );
    }
    return pendingRes;
  }

  return executeInstantRetailOrder(env, db, {
    tenant,
    tenantAgentId,
    currentSiteAgentId,
    user,
    orderNo,
    publicNo,
    reqOrigin,
    buyerIp,
    email,
    paymentMethod,
    product,
    specs,
    selectedSpec,
    effectiveProductTitle,
    qty,
    unitPrice,
    totalAmount,
    discountAmount,
    promoUsedAmount,
    couponIdClaimed,
    buyerAgentForWholesale,
    stockMode,
    deliveryType,
    availability,
    commerce,
    customInputs: body.custom_inputs,
    orderWarranty,
  });
}
