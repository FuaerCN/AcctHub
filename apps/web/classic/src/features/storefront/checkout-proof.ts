import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import { BUSINESS_LIMITS } from '../../../shared/constants/limits';
import type { Product } from '../../types';

export type CheckoutProof = { idempotency_key: string; checkout_secret: string; guestSecret?: string };

export type CheckoutParamsSnapshot = {
  scope: string;
  specId: string;
  quantity: number;
  paymentMethod: string;
  groupBuyMode: 'regular' | 'start' | 'join';
  groupBuyCode: string;
  selectedCardId: number | null;
  appliedCouponCode: string;
  contactEmail: string;
  queryPassword: string;
  usePromoBalance: boolean;
  customInputsJson: string;
};

export function resolveSpecStock(product: Product, spec: Product['specs'][number] | null): number {
  if (product.stock_mode === 'cards' && product.delivery_type !== 'api_key') {
    if (spec && product.spec_stock) {
      const exact = product.spec_stock[spec.id];
      if (typeof exact === 'number') return exact;
      if (product.specs.length <= 1 && typeof product.spec_stock.default === 'number') {
        return product.spec_stock.default;
      }
      return 0;
    }
  }
  return product.available_stock;
}

export function resolveCheckoutQtyBounds(params: {
  product: Product;
  groupBuyMode: 'regular' | 'start' | 'join';
  selectedCardId: number | null;
  activeSpecStock: number;
}): { minBuyQty: number; maxBuyQty: number } {
  const { product, groupBuyMode, selectedCardId, activeSpecStock } = params;
  const singleLocked = groupBuyMode !== 'regular' || selectedCardId !== null;
  const minBuyQty = singleLocked ? 1 : Math.max(1, Number(product.min_quantity || 1));
  const productMaxCap =
    Number(product.max_quantity || 0) > 0
      ? Math.min(BUSINESS_LIMITS.MAX_ORDER_QUANTITY, Number(product.max_quantity))
      : BUSINESS_LIMITS.MAX_ORDER_QUANTITY;
  const maxBuyQty = singleLocked
    ? 1
    : Math.max(minBuyQty, Math.min(productMaxCap, activeSpecStock || productMaxCap));
  return { minBuyQty, maxBuyQty };
}

export function resolveProductSwitchDefaults(
  product: Product,
  initialSpecId?: string,
  initialGroupBuyCode?: string
) {
  const nextSpecId =
    initialSpecId && product.specs.some((s) => s.id === initialSpecId)
      ? initialSpecId
      : product.specs[0]?.id || '';
  const nextGroupBuyMode: 'regular' | 'start' | 'join' =
    product.group_buy?.enabled && product.group_buy.price && initialGroupBuyCode ? 'join' : 'regular';
  const nextGroupBuyCode = initialGroupBuyCode || '';
  const nextSpec = product.specs.find((s) => s.id === nextSpecId) || product.specs[0] || null;
  const nextSpecStock = resolveSpecStock(product, nextSpec);
  const { minBuyQty: nextMinQty, maxBuyQty: nextMaxQty } = resolveCheckoutQtyBounds({
    product,
    groupBuyMode: nextGroupBuyMode,
    selectedCardId: null,
    activeSpecStock: nextSpecStock,
  });
  const nextQuantity = nextSpecStock > 0 && nextMinQty > nextMaxQty ? nextMaxQty : nextMinQty;
  return { nextSpecId, nextGroupBuyMode, nextGroupBuyCode, nextQuantity };
}

export function readCheckoutProof(key: string): CheckoutProof | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(key) || 'null') as Partial<CheckoutProof> | null;
    if (!p?.idempotency_key || !/^[a-f0-9]{64}$/.test(p.checkout_secret ?? '')) return null;
    return {
      idempotency_key: p.idempotency_key,
      checkout_secret: p.checkout_secret as string,
      guestSecret: typeof p.guestSecret === 'string' ? p.guestSecret : undefined,
    };
  } catch {
    return null;
  }
}

export function saveCheckoutProof(key: string, proof: CheckoutProof | null) {
  try {
    if (proof) sessionStorage.setItem(key, JSON.stringify(proof));
    else sessionStorage.removeItem(key);
  } catch {
    /* 忽略无痕模式或存储受限错误 */
  }
}

export function createFreshCheckoutProof(): CheckoutProof {
  return {
    idempotency_key: `ord_${crypto.randomUUID()}`,
    checkout_secret: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join(''),
  };
}

/** 管理结账幂等凭据生命周期（支持同实例商品切换、首次默认支付回填豁免及收银台已付清理） */
export function useCheckoutProofLifecycle(params: {
  checkoutKey: string;
  paidResetSignal: number;
  snapshot: CheckoutParamsSnapshot;
  autoFilledEmailRef: MutableRefObject<string | null>;
  autoInitPaymentRef: MutableRefObject<string | null>;
  pendingAutoResetRef: MutableRefObject<(Partial<CheckoutParamsSnapshot> & { scope: string }) | null>;
  onPaidResetClearError: () => void;
}) {
  const {
    checkoutKey,
    paidResetSignal,
    snapshot,
    autoFilledEmailRef,
    autoInitPaymentRef,
    pendingAutoResetRef,
    onPaidResetClearError,
  } = params;
  const [canRecover, setCanRecover] = useState(() => Boolean(readCheckoutProof(checkoutKey)));
  const proofRef = useRef<{ scope: string; proof: CheckoutProof } | null>(null);
  const checkoutParamsSnapshotRef = useRef<CheckoutParamsSnapshot | null>(null);
  const lastPaidSignalRef = useRef(paidResetSignal);

  useEffect(() => {
    setCanRecover(Boolean(readCheckoutProof(checkoutKey)));
  }, [checkoutKey]);

  useEffect(() => {
    if (paidResetSignal > 0 && paidResetSignal !== lastPaidSignalRef.current) {
      lastPaidSignalRef.current = paidResetSignal;
      proofRef.current = null;
      saveCheckoutProof(checkoutKey, null);
      setCanRecover(false);
      onPaidResetClearError();
    }
  }, [checkoutKey, paidResetSignal, onPaidResetClearError]);

  const {
    scope,
    specId,
    quantity,
    paymentMethod,
    groupBuyMode,
    groupBuyCode,
    selectedCardId,
    appliedCouponCode,
    contactEmail,
    queryPassword,
    usePromoBalance,
    customInputsJson,
  } = snapshot;

  useEffect(() => {
    const current: CheckoutParamsSnapshot = {
      scope,
      specId,
      quantity,
      paymentMethod,
      groupBuyMode,
      groupBuyCode,
      selectedCardId,
      appliedCouponCode,
      contactEmail,
      queryPassword,
      usePromoBalance,
      customInputsJson,
    };
    const prev = checkoutParamsSnapshotRef.current;
    if (prev === null || prev.scope !== current.scope) {
      checkoutParamsSnapshotRef.current = current;
      if (prev !== null && proofRef.current?.scope !== current.scope) {
        proofRef.current = null;
      }
      const pendingReset = pendingAutoResetRef.current;
      if (pendingReset && pendingReset.scope === current.scope) {
        const alreadyAligned =
          current.specId === pendingReset.specId &&
          current.quantity === pendingReset.quantity &&
          current.groupBuyMode === pendingReset.groupBuyMode &&
          current.groupBuyCode === pendingReset.groupBuyCode &&
          current.selectedCardId === pendingReset.selectedCardId &&
          current.appliedCouponCode === pendingReset.appliedCouponCode &&
          current.queryPassword === pendingReset.queryPassword &&
          current.usePromoBalance === pendingReset.usePromoBalance &&
          current.customInputsJson === pendingReset.customInputsJson;
        if (alreadyAligned) {
          pendingAutoResetRef.current = null;
        }
      }
      return;
    }

    const autoReset =
      pendingAutoResetRef.current?.scope === current.scope ? pendingAutoResetRef.current : null;
    if (autoReset) {
      pendingAutoResetRef.current = null;
    }

    const paymentChanged =
      current.paymentMethod !== prev.paymentMethod && current.paymentMethod !== autoInitPaymentRef.current;
    if (
      current.paymentMethod !== prev.paymentMethod &&
      current.paymentMethod === autoInitPaymentRef.current
    ) {
      autoInitPaymentRef.current = null;
    }

    const emailChanged =
      current.contactEmail !== prev.contactEmail && current.contactEmail !== autoFilledEmailRef.current;
    if (current.contactEmail !== prev.contactEmail && current.contactEmail === autoFilledEmailRef.current) {
      autoFilledEmailRef.current = null;
    }

    const hasUserParamChange =
      paymentChanged ||
      emailChanged ||
      (current.specId !== prev.specId && current.specId !== autoReset?.specId) ||
      (current.quantity !== prev.quantity && current.quantity !== autoReset?.quantity) ||
      (current.groupBuyMode !== prev.groupBuyMode && current.groupBuyMode !== autoReset?.groupBuyMode) ||
      (current.groupBuyCode !== prev.groupBuyCode && current.groupBuyCode !== autoReset?.groupBuyCode) ||
      (current.selectedCardId !== prev.selectedCardId &&
        current.selectedCardId !== autoReset?.selectedCardId) ||
      (current.appliedCouponCode !== prev.appliedCouponCode &&
        current.appliedCouponCode !== autoReset?.appliedCouponCode) ||
      (current.queryPassword !== prev.queryPassword && current.queryPassword !== autoReset?.queryPassword) ||
      (current.usePromoBalance !== prev.usePromoBalance &&
        current.usePromoBalance !== autoReset?.usePromoBalance) ||
      (current.customInputsJson !== prev.customInputsJson &&
        current.customInputsJson !== autoReset?.customInputsJson);

    checkoutParamsSnapshotRef.current = current;
    if (hasUserParamChange) {
      proofRef.current = null;
      saveCheckoutProof(scope, null);
      setCanRecover(false);
    }
  }, [
    appliedCouponCode,
    autoFilledEmailRef,
    autoInitPaymentRef,
    contactEmail,
    customInputsJson,
    groupBuyCode,
    groupBuyMode,
    paymentMethod,
    pendingAutoResetRef,
    quantity,
    queryPassword,
    scope,
    selectedCardId,
    specId,
    usePromoBalance,
  ]);

  const getProof = () =>
    proofRef.current?.scope === checkoutKey ? proofRef.current.proof : readCheckoutProof(checkoutKey);

  const persistProof = (proof: CheckoutProof) => {
    proofRef.current = { scope: checkoutKey, proof };
    saveCheckoutProof(checkoutKey, proof);
    setCanRecover(true);
  };

  const resetCheckoutProof = () => {
    proofRef.current = null;
    saveCheckoutProof(checkoutKey, null);
    setCanRecover(false);
  };

  return {
    canRecover,
    setCanRecover,
    proofRef,
    getProof,
    persistProof,
    resetCheckoutProof,
  };
}
