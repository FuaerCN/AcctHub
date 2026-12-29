import { type MutableRefObject, useEffect, useMemo, useRef, useState } from 'react';
import { fmt } from '../../i18n';
import type { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { toast } from '../../lib/toast';
import { useValidateCouponMutation } from '../../queries/storefront.queries';
import type { AppliedCouponSummary } from './useCheckoutPricingPreview';

export interface ValidateCouponContext {
  preCouponTotal: number;
  productId: number;
  specId?: string;
  quantity: number;
  selectedCardId?: number;
  usePromoBalance: boolean;
  effectiveGroupBuyMode?: 'start' | 'join';
  effectiveGroupBuyCode?: string;
  trimmedAccessCode?: string;
}

/** 生成在途验券请求去重签名，阻断同参数双击并发重复打接口，同时允许更换券码或规格后立即抢占最新请求 */
export function buildCouponValidateKey(scope: string, code: string, ctx: ValidateCouponContext): string {
  return JSON.stringify([
    scope,
    code.toUpperCase(),
    ctx.productId,
    ctx.specId ?? '',
    ctx.quantity,
    ctx.preCouponTotal,
    ctx.selectedCardId ?? null,
    ctx.usePromoBalance,
    ctx.effectiveGroupBuyMode ?? '',
    ctx.effectiveGroupBuyCode ?? '',
    ctx.trimmedAccessCode ?? '',
  ]);
}

/**
 * 结账优惠券输入、异步验券序号隔离与跨规格/跨会话原子失效子状态机
 */
export function useCheckoutCoupon(params: {
  checkoutKey: string;
  latestScopeRef: MutableRefObject<string>;
  sf: ReturnType<typeof useStorefrontI18n>;
}) {
  const { checkoutKey, latestScopeRef, sf } = params;
  const validateCouponMutation = useValidateCouponMutation();

  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<AppliedCouponSummary | null>(null);
  const [couponError, setCouponError] = useState('');
  const [validatingCoupon, setValidatingCoupon] = useState(false);
  const couponReqSeqRef = useRef(0);
  const inFlightCouponKeyRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      couponReqSeqRef.current += 1;
      inFlightCouponKeyRef.current = null;
    };
  }, []);

  const invalidateCouponState = useMemo(
    () =>
      (clearInput = false) => {
        couponReqSeqRef.current += 1;
        inFlightCouponKeyRef.current = null;
        setValidatingCoupon(false);
        setAppliedCoupon(null);
        setCouponError('');
        if (clearInput) {
          setCouponInput('');
        }
      },
    []
  );

  const handleServerCouponInvalid = useMemo(
    () => (msg: string) => {
      couponReqSeqRef.current += 1;
      inFlightCouponKeyRef.current = null;
      setValidatingCoupon(false);
      setAppliedCoupon(null);
      setCouponError(msg);
    },
    []
  );

  const applyCouponWithContext = async (ctx: ValidateCouponContext) => {
    const code = couponInput.trim();
    if (!code) return;
    const reqScope = checkoutKey;
    const reqKey = buildCouponValidateKey(reqScope, code, ctx);
    if (inFlightCouponKeyRef.current === reqKey) return;
    const reqSeq = ++couponReqSeqRef.current;
    inFlightCouponKeyRef.current = reqKey;
    setValidatingCoupon(true);
    setCouponError('');
    try {
      const codes = [
        ...new Set(
          code
            .split(/[,，]/)
            .map((v) => v.trim())
            .filter(Boolean)
        ),
      ];
      if (!codes.length || codes.length > 3) throw new Error(sf.couponPlaceholder);
      let res: Awaited<ReturnType<typeof validateCouponMutation.mutateAsync>> | undefined;
      for (const candidate of codes) {
        if (couponReqSeqRef.current !== reqSeq || latestScopeRef.current !== reqScope) return;
        try {
          const offer = await validateCouponMutation.mutateAsync({
            code: candidate,
            subtotal: ctx.preCouponTotal,
            product_id: ctx.productId,
            spec_id: ctx.specId,
            quantity: ctx.quantity,
            selected_card_id: ctx.selectedCardId,
            use_promo_balance: ctx.usePromoBalance || undefined,
            group_buy_mode: ctx.effectiveGroupBuyMode,
            group_buy_code: ctx.effectiveGroupBuyCode,
            ...(ctx.trimmedAccessCode ? { access_code: ctx.trimmedAccessCode } : {}),
          });
          if (!res || offer.discount_amount > res.discount_amount) res = offer;
        } catch (err) {
          if (!(err instanceof Error) || !['UNAVAILABLE', 'INVALID'].includes(err.message)) throw err;
        }
      }
      if (!res) throw new Error(sf.errCouponInvalid);
      if (couponReqSeqRef.current !== reqSeq || latestScopeRef.current !== reqScope) return;
      setAppliedCoupon({
        collector: res.collector,
        code: res.coupon.code,
        name: res.coupon.name,
        discount_amount: res.discount_amount,
      });
      toast.success(
        fmt(sf.couponAppliedToast, {
          name: res.coupon.name,
          amount: res.discount_amount.toFixed(2),
        })
      );
    } catch (err) {
      if (couponReqSeqRef.current !== reqSeq || latestScopeRef.current !== reqScope) return;
      const msg = err instanceof Error ? err.message : sf.errCouponInvalid;
      setAppliedCoupon(null);
      setCouponError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      if (couponReqSeqRef.current === reqSeq && latestScopeRef.current === reqScope) {
        inFlightCouponKeyRef.current = null;
        setValidatingCoupon(false);
      }
    }
  };

  return {
    couponInput,
    setCouponInput,
    appliedCoupon,
    setAppliedCoupon,
    couponError,
    setCouponError,
    validatingCoupon,
    invalidateCouponState,
    handleServerCouponInvalid,
    applyCouponWithContext,
  };
}
