import { useEffect, useMemo, useRef, useState } from 'react';
import { paymentRestriction, type Restriction } from '../../../../../../packages/contracts/payment-policy';
import type { StorefrontCheckoutPreviewDto } from '../../../shared/contracts/storefront.contract';
import { resolveFlashSaleSpecUnitPrice } from '../../../shared/domain/commerce-modes';
import { roundCurrency } from '../../../shared/domain/money';
import { computePaymentFee } from '../../../shared/domain/payment-plugin-settings';
import { normalizeTierPricingRules, resolveEffectiveUnitPrice } from '../../../shared/domain/pricing';
import { host } from '../../host';
import { useCheckoutPreviewMutation } from '../../queries/storefront.queries';
import type { BootstrapPayload, Product, UserProfile } from '../../types';
import { getStorefrontAgentRate } from './agent-pricing';

export interface AppliedCouponSummary {
  collector: Product['collector'];
  code: string;
  name: string;
  discount_amount: number;
}

/** 生成分站服务端试算缓存签名：纳入实时单价、折前总额、租户与代理折扣，避免闪购切换或目录改价后命中陈旧 15s 缓存 */
export function buildCheckoutPreviewSignature(params: {
  payload: Record<string, unknown>;
  userId: number | null;
  promoBalance: number;
  preCouponTotal: number;
  unitPrice: number;
  tenantAgentId: number | null;
  agentDiscountRate: number | null;
}): string {
  return JSON.stringify({
    ...params.payload,
    userId: params.userId,
    promoBalance: params.promoBalance,
    preCouponTotal: params.preCouponTotal,
    unitPrice: params.unitPrice,
    tenantAgentId: params.tenantAgentId,
    agentDiscountRate: params.agentDiscountRate,
  });
}

/** 前台商品结账同源定价与分站服务端防击穿试算 Hook */
export function useCheckoutPricingPreview(params: {
  product: Product;
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  activeSpec: Product['specs'][number] | null;
  quantity: number;
  groupBuyMode: 'regular' | 'start' | 'join';
  groupBuyCode: string;
  selectedCardId: number | null;
  cardSelectFee: number;
  appliedCoupon: AppliedCouponSummary | null;
  usePromoBalance: boolean;
  paymentMethod: string;
  accessCode?: string;
  onServerCouponInvalid: (errorMsg: string) => void;
}) {
  const {
    product,
    bootstrap,
    user,
    activeSpec,
    quantity,
    groupBuyMode,
    groupBuyCode,
    selectedCardId,
    cardSelectFee,
    appliedCoupon,
    usePromoBalance,
    paymentMethod,
    accessCode,
    onServerCouponInvalid,
  } = params;

  const checkoutPreviewMutation = useCheckoutPreviewMutation();
  const agentRate = getStorefrontAgentRate(user, bootstrap?.tenant);
  const userIsAgent = agentRate !== null;
  const agentTier = userIsAgent ? user?.agent_tier : null;
  const retailUnitPrice = activeSpec ? activeSpec.price : product.price;
  const isFlashActive = product.flash_sale?.status === 'active' && Boolean(product.flash_sale.price);
  const isSubAgentSite = Boolean(bootstrap?.tenant.isSubAgent);
  const preFlashRetailUnit = isFlashActive
    ? (activeSpec?.pre_flash_price ??
      (activeSpec ? undefined : product.pre_flash_price) ??
      (isSubAgentSite
        ? (activeSpec?.original_price ?? product.original_price ?? retailUnitPrice)
        : (activeSpec?.base_price ?? product.base_price)))
    : retailUnitPrice;

  const tierRules = useMemo(
    () => (userIsAgent || !isSubAgentSite ? normalizeTierPricingRules(product.tier_pricing) : []),
    [product.tier_pricing, userIsAgent, isSubAgentSite]
  );

  const bulkTierUnitPrices = activeSpec?.bulk_tier_unit_prices ?? product.bulk_tier_unit_prices;
  const bulkBaseUnit = userIsAgent ? (activeSpec?.base_price ?? product.base_price) : preFlashRetailUnit;
  const unitEval = useMemo(() => {
    return resolveEffectiveUnitPrice({
      retailUnitPrice: bulkBaseUnit,
      quantity,
      tiers: tierRules,
      agentDiscountRate: agentRate,
      tierUnitPrices: bulkTierUnitPrices,
    });
  }, [agentRate, bulkBaseUnit, bulkTierUnitPrices, quantity, tierRules]);

  const bulkDisplayTiers = useMemo(
    () =>
      tierRules.map((tier) => {
        const unitPrice = bulkTierUnitPrices?.[tier.min_qty];
        return unitPrice === undefined || bulkBaseUnit <= 0
          ? tier
          : { ...tier, discount_rate: unitPrice / bulkBaseUnit };
      }),
    [bulkBaseUnit, bulkTierUnitPrices, tierRules]
  );

  const regularUnitCandidate = isFlashActive
    ? Math.min(unitEval.unitPrice, retailUnitPrice)
    : unitEval.unitPrice;
  const memberUnitPrice =
    user && product.member_price && product.member_price > 0
      ? activeSpec?.member_price != null && activeSpec.member_price > 0
        ? activeSpec.member_price
        : resolveFlashSaleSpecUnitPrice({
            baseProductPrice: product.base_price > 0 ? product.base_price : preFlashRetailUnit,
            specRetailPrice: preFlashRetailUnit,
            flashSalePrice: product.member_price,
            specsCount: product.specs.length,
          })
      : null;
  const memberUnitCandidate =
    memberUnitPrice !== null ? Math.min(regularUnitCandidate, memberUnitPrice) : regularUnitCandidate;
  const isGroupBuyActive = Boolean(product.group_buy?.enabled && product.group_buy.price);
  const effectiveGroupBuyMode = isGroupBuyActive && groupBuyMode !== 'regular' ? groupBuyMode : undefined;
  const effectiveGroupBuyCode =
    effectiveGroupBuyMode === 'join' ? groupBuyCode.trim() || undefined : undefined;
  const isCardSelectionAllowed = Boolean(product.allow_card_selection) && !effectiveGroupBuyMode;

  const unitPrice =
    effectiveGroupBuyMode && product.group_buy?.price ? product.group_buy.price : memberUnitCandidate;

  const effectiveSelectFee = isCardSelectionAllowed && selectedCardId !== null ? cardSelectFee : 0;
  const preCouponTotal = Number((unitPrice * quantity + effectiveSelectFee).toFixed(2));
  const isPrivateProduct = Boolean(
    product.is_private || (product.owner_agent_id && product.owner_agent_id > 0)
  );
  // 私有商品与代理常规批发拿货订单不支持使用零售推广消费金抵扣（拼团统一按零售拼团价成交除外）
  const isAgentWholesaleOrder = userIsAgent && !effectiveGroupBuyMode && !isPrivateProduct;
  const availablePromo = isPrivateProduct || isAgentWholesaleOrder ? 0 : Number(user?.promo_balance || 0);
  const shouldUseServerCheckoutPreview =
    (isSubAgentSite || usePromoBalance) &&
    !isPrivateProduct &&
    (Boolean(appliedCoupon?.code) || (usePromoBalance && Boolean(user) && availablePromo >= 0.01));

  const trimmedAccessCode = accessCode?.trim() || undefined;

  const previewRequestPayload = useMemo(
    () => ({
      product_id: product.id,
      spec_id: activeSpec?.id,
      quantity,
      coupon_code: appliedCoupon?.code || undefined,
      use_promo_balance: Boolean(usePromoBalance),
      selected_card_id: isCardSelectionAllowed ? (selectedCardId ?? undefined) : undefined,
      group_buy_mode: effectiveGroupBuyMode,
      group_buy_code: effectiveGroupBuyCode,
      ...(trimmedAccessCode ? { access_code: trimmedAccessCode } : {}),
    }),
    [
      product.id,
      activeSpec?.id,
      quantity,
      appliedCoupon?.code,
      usePromoBalance,
      isCardSelectionAllowed,
      selectedCardId,
      effectiveGroupBuyMode,
      effectiveGroupBuyCode,
      trimmedAccessCode,
    ]
  );

  const tenantAgentId = bootstrap?.tenant.agentId ?? null;
  const agentDiscountRate = agentTier?.discount_rate ?? null;

  const previewSignature = useMemo(
    () =>
      shouldUseServerCheckoutPreview
        ? buildCheckoutPreviewSignature({
            payload: previewRequestPayload,
            userId: user?.id ?? null,
            promoBalance: availablePromo,
            preCouponTotal,
            unitPrice,
            tenantAgentId,
            agentDiscountRate,
          })
        : '',
    [
      shouldUseServerCheckoutPreview,
      previewRequestPayload,
      user?.id,
      availablePromo,
      preCouponTotal,
      unitPrice,
      tenantAgentId,
      agentDiscountRate,
    ]
  );

  const [serverPreview, setServerPreview] = useState<{
    signature: string;
    data: StorefrontCheckoutPreviewDto;
  } | null>(null);
  const previewCacheRef = useRef<Map<string, { data: StorefrontCheckoutPreviewDto; expiresAt: number }>>(
    new Map()
  );
  const previewPayloadRef = useRef(previewRequestPayload);
  previewPayloadRef.current = previewRequestPayload;
  const latestPreviewSignatureRef = useRef(previewSignature);
  latestPreviewSignatureRef.current = previewSignature;
  const checkoutPreviewMutateRef = useRef(checkoutPreviewMutation.mutateAsync);
  checkoutPreviewMutateRef.current = checkoutPreviewMutation.mutateAsync;
  const onInvalidRef = useRef(onServerCouponInvalid);
  onInvalidRef.current = onServerCouponInvalid;

  useEffect(() => {
    void product.id;
    void user?.id;
    void tenantAgentId;
    previewCacheRef.current.clear();
  }, [product.id, user?.id, tenantAgentId]);

  useEffect(() => {
    if (!shouldUseServerCheckoutPreview || !previewSignature) {
      setServerPreview((prev) => (prev === null ? prev : null));
      return;
    }
    const cached = previewCacheRef.current.get(previewSignature);
    if (cached && cached.expiresAt > Date.now()) {
      setServerPreview((prev) =>
        prev?.signature === previewSignature && prev.data === cached.data
          ? prev
          : { signature: previewSignature, data: cached.data }
      );
      return;
    }
    if (cached) previewCacheRef.current.delete(previewSignature);
    let cancelled = false;
    const timer = setTimeout(() => {
      const reqSig = previewSignature;
      const previewRequestPayload = previewPayloadRef.current;
      void checkoutPreviewMutateRef
        .current(previewRequestPayload)
        .then((res) => {
          if (cancelled || latestPreviewSignatureRef.current !== reqSig) return;
          if (previewRequestPayload.coupon_code && !res.coupon_valid && res.coupon_error) {
            previewCacheRef.current.delete(reqSig);
            setServerPreview(null);
            onInvalidRef.current(res.coupon_error);
            return;
          }
          const writeNow = Date.now();
          for (const [key, entry] of previewCacheRef.current) {
            if (entry.expiresAt <= writeNow) previewCacheRef.current.delete(key);
          }
          if (previewCacheRef.current.size >= 16) {
            const oldestKey = previewCacheRef.current.keys().next().value;
            if (oldestKey !== undefined) previewCacheRef.current.delete(oldestKey);
          }
          previewCacheRef.current.set(reqSig, { data: res, expiresAt: writeNow + 15_000 });
          setServerPreview({ signature: reqSig, data: res });
        })
        .catch(() => {
          if (!cancelled && latestPreviewSignatureRef.current === reqSig) {
            setServerPreview(null);
          }
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldUseServerCheckoutPreview, previewSignature]);

  const matchedServerPreview =
    shouldUseServerCheckoutPreview && serverPreview?.signature === previewSignature
      ? serverPreview.data
      : null;
  const couponOff = matchedServerPreview
    ? matchedServerPreview.coupon_discount
    : appliedCoupon
      ? Math.max(0, Math.min(Math.max(0, preCouponTotal - 0.01), appliedCoupon.discount_amount))
      : 0;
  const payableAfterCoupon = Math.max(0.01, Number((preCouponTotal - couponOff).toFixed(2)));
  const promoUsedPreview = matchedServerPreview ? matchedServerPreview.promo_used_amount : 0;
  const totalAmount = matchedServerPreview
    ? matchedServerPreview.total_amount
    : Math.max(0, Number((payableAfterCoupon - promoUsedPreview).toFixed(2)));
  const totalSaved = Math.max(0, Number(((retailUnitPrice - unitPrice) * quantity + couponOff).toFixed(2)));

  const hasSignedInUser = Boolean(user);
  const { availablePayments, blockedPayments } = useMemo(() => {
    const collector = product.collector;
    const own = bootstrap?.tenant_payment_methods ?? [];
    const all = bootstrap?.payment_methods ?? [];
    const methods = collector
      ? (host.checkout?.methods ?? [
          { id: 'alipay', name: 'Alipay', enabled: 1, description: '' },
          { id: 'epay_alipay', name: 'Epay · Alipay', enabled: 1, description: '' },
          { id: 'epay_wxpay', name: 'Epay · WeChat Pay', enabled: 1, description: '' },
        ])
      : isPrivateProduct
        ? own.length
          ? own
          : all.filter((m) => m.is_tenant_own)
        : all.filter((m) => !m.is_tenant_own);
    const availablePayments: BootstrapPayload['payment_methods'] = [];
    const blockedPayments: { name: string; reason: Restriction }[] = [];
    const cents = BigInt(Math.round(totalAmount * 100));
    for (const m of methods) {
      if (!m.enabled) continue;
      if (m.id === 'balance') {
        if (hasSignedInUser && !collector) availablePayments.push(m);
        continue;
      }
      if (collector && host.checkout?.collectorMethods && !host.checkout.collectorMethods.includes(m.id))
        continue;
      const provider =
        host.checkout?.protocol?.(m.id) ?? (host.checkout?.channel(m.id) ?? m.id).split('_')[0];
      const reason = paymentRestriction(provider, cents, {
        collector: collector ? (collector.providers ?? []) : undefined,
        walletOnly: !!effectiveGroupBuyMode || !!selectedCardId,
      });
      if (reason) blockedPayments.push({ name: m.name, reason });
      else availablePayments.push(m);
    }
    return { availablePayments, blockedPayments };
  }, [
    bootstrap?.payment_methods,
    bootstrap?.tenant_payment_methods,
    product.collector,
    hasSignedInUser,
    isPrivateProduct,
    effectiveGroupBuyMode,
    selectedCardId,
    totalAmount,
  ]);

  const selectedPaymentObj = availablePayments.find((p) => p.id === paymentMethod) ?? null;
  const paymentFeeRatePct = paymentMethod === 'balance' ? 0 : Number(selectedPaymentObj?.fee_rate_pct || 0);
  const paymentFeeAmount = computePaymentFee(totalAmount, paymentFeeRatePct);
  const payableWithFee = roundCurrency(totalAmount + paymentFeeAmount);
  const balanceInsufficient =
    paymentMethod === 'balance' && user && totalAmount > 0 && user.balance < totalAmount;

  return {
    userIsAgent,
    agentTier,
    retailUnitPrice,
    tierRules,
    bulkDisplayTiers,
    unitEval,
    unitPrice,
    effectiveSelectFee,
    preCouponTotal,
    effectiveGroupBuyMode,
    effectiveGroupBuyCode,
    trimmedAccessCode,
    promoUsedPreview,
    totalAmount,
    totalSaved,
    availablePayments,
    blockedPayments,
    paymentFeeRatePct,
    paymentFeeAmount,
    payableWithFee,
    balanceInsufficient,
  };
}
