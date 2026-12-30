import { type SetStateAction, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { paymentRestriction } from '../../../../../../packages/contracts/payment-policy';
import { guestCheckout, guestReceipts } from '../../api/guest-checkout';
import { ApiRequestError, getCurrentHostScope } from '../../api/http';
import { type CheckoutResult, ordersApi } from '../../api/orders.api';
import { openConfirm } from '../../components/ConfirmDialog';
import { host } from '../../host';
import { fmt, useI18n } from '../../i18n';
import { collectionText } from '../../i18n/collection';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { cartItems, cartKey, readCart, updateCart } from '../../lib/cart';
import { toast } from '../../lib/toast';
import { useCreateOrderMutation, useRecoverCheckoutMutation } from '../../queries/orders.queries';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, Product, UserProfile } from '../../types';
import {
  type CheckoutParamsSnapshot,
  createFreshCheckoutProof,
  readCheckoutProof,
  resolveCheckoutQtyBounds,
  resolveProductSwitchDefaults,
  resolveSpecStock,
  saveCheckoutProof,
  useCheckoutProofLifecycle,
} from './checkout-proof';
import { guestMessages } from './guest-messages';
import { notifyOrderCompletionToast } from './orderCompletionToast';
import { captureAnswers, usePurchaseFields } from './PurchaseFields';
import { useCheckoutCoupon } from './useCheckoutCoupon';
import { useCheckoutPricingPreview } from './useCheckoutPricingPreview';
import { useCheckoutRestock } from './useCheckoutRestock';

export { notifyOrderCompletionToast };

/** 商品详情页结账表单状态与提交恢复编排 Hook */
export function useProductCheckout({
  product,
  bootstrap,
  user,
  initialSpecId,
  accessCode,
  initialGroupBuyCode,
  paidResetSignal = 0,
  onDelivered,
  onRequirePayment,
}: {
  product: Product;
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  initialSpecId?: string;
  accessCode?: string;
  initialGroupBuyCode?: string;
  paidResetSignal?: number;
  onDelivered: (order: OrderRecord, balance?: number) => void;
  onRequirePayment: (intent: PaymentIntentInfo) => void;
}) {
  const sf = useStorefrontI18n();
  const navigate = useNavigate();
  const { locale } = useI18n();
  const guestText = guestMessages(locale);
  const createOrderMutation = useCreateOrderMutation();
  const recoverCheckoutMutation = useRecoverCheckoutMutation();

  const [selectedSpecId, setSelectedSpecId] = useState<string>(() => {
    if (initialSpecId && product.specs.some((s) => s.id === initialSpecId)) return initialSpecId;
    return product.specs[0]?.id || '';
  });
  const selectedSpecIdRef = useRef(selectedSpecId);
  selectedSpecIdRef.current = selectedSpecId;
  const [groupBuyMode, setGroupBuyMode] = useState<'regular' | 'start' | 'join'>(() =>
    product.group_buy?.enabled && initialGroupBuyCode ? 'join' : 'regular'
  );
  const needsForm = Boolean(
    product.hasForm && (user || !product.require_login) && groupBuyMode === 'regular'
  );
  const purchaseFields = usePurchaseFields(product.slug, needsForm);
  const [groupBuyCode, setGroupBuyCode] = useState<string>(initialGroupBuyCode || '');
  const [selectedCardId, setSelectedCardId] = useState<number | null>(null);
  const [cardSelectFee, setCardSelectFee] = useState(0);
  const minBuyQty =
    groupBuyMode !== 'regular' || selectedCardId !== null
      ? 1
      : Math.max(1, Number(product.min_quantity || 1));
  const [quantity, setQuantity] = useState(minBuyQty);
  const [contactEmail, setContactEmail] = useState(user?.email || '');
  const contactEmailRef = useRef(contactEmail);
  contactEmailRef.current = contactEmail;
  const [queryPassword, setQueryPassword] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<string>('');
  const [promoSelected, setUsePromoBalance] = useState(false);

  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const cart = cartKey(bootstrap?.tenant.slug, user);
  const checkoutKey = `accthub.checkout.${getCurrentHostScope()}.${cart}.${product.slug}`;
  const checkoutBusy = useRef(false);
  const checkoutSeqRef = useRef(0);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);

  const autoFilledEmailRef = useRef<string | null>(null);
  const hasResolvedInitialPaymentRef = useRef(false);
  const autoInitPaymentRef = useRef<string | null>(null);
  const prevProductIdRef = useRef(product.id);
  const latestScopeRef = useRef(checkoutKey);
  latestScopeRef.current = checkoutKey;
  const pendingAutoResetRef = useRef<(Partial<CheckoutParamsSnapshot> & { scope: string }) | null>(null);

  const {
    couponInput,
    setCouponInput,
    appliedCoupon,
    couponError,
    setCouponError,
    validatingCoupon,
    invalidateCouponState,
    handleServerCouponInvalid,
    applyCouponWithContext,
  } = useCheckoutCoupon({ checkoutKey, latestScopeRef, sf });

  const {
    restockEmail,
    setRestockEmail,
    restockDoneMsg,
    restockLoading,
    latestActiveSpecIdRef,
    invalidateRestockState,
    subscribeRestockWithContext,
  } = useCheckoutRestock({
    initialEmail: user?.email || '',
    checkoutKey,
    latestScopeRef,
    sf,
    onSubmitError: setSubmitError,
  });

  const collector = appliedCoupon ? appliedCoupon.collector : product.collector;
  const [mixed, setMixed] = useState(false);
  const allowCredit =
    !!user &&
    user.role !== 'agent' &&
    !product.is_private &&
    !product.owner_agent_id &&
    !collector &&
    groupBuyMode === 'regular' &&
    !product.allow_card_selection;
  const usePromoBalance = allowCredit && promoSelected;
  const appliedCouponCode = appliedCoupon?.code ?? '';
  const customInputsJson = useMemo(
    () => JSON.stringify(Object.entries(customInputs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    [customInputs]
  );
  const clearSubmitError = useMemo(() => () => setSubmitError(''), []);

  const { canRecover, setCanRecover, proofRef, getProof, persistProof, resetCheckoutProof } =
    useCheckoutProofLifecycle({
      checkoutKey,
      paidResetSignal,
      snapshot: {
        scope: checkoutKey,
        specId: selectedSpecId,
        quantity,
        paymentMethod: mixed ? `${paymentMethod}-wallet` : paymentMethod,
        groupBuyMode,
        groupBuyCode,
        selectedCardId,
        appliedCouponCode,
        contactEmail,
        queryPassword,
        usePromoBalance,
        customInputsJson,
      },
      autoFilledEmailRef,
      autoInitPaymentRef,
      pendingAutoResetRef,
      onPaidResetClearError: clearSubmitError,
    });

  useEffect(() => {
    if (prevProductIdRef.current === product.id) return;
    prevProductIdRef.current = product.id;

    const { nextSpecId, nextGroupBuyMode, nextGroupBuyCode, nextQuantity } = resolveProductSwitchDefaults(
      product,
      initialSpecId,
      initialGroupBuyCode
    );

    proofRef.current = null;
    hasResolvedInitialPaymentRef.current = false;
    autoInitPaymentRef.current = null;
    pendingAutoResetRef.current = {
      scope: checkoutKey,
      specId: nextSpecId,
      quantity: nextQuantity,
      groupBuyMode: nextGroupBuyMode,
      groupBuyCode: nextGroupBuyCode,
      selectedCardId: null,
      appliedCouponCode: '',
      queryPassword: '',
      usePromoBalance: false,
      customInputsJson: '[]',
    };

    setSelectedSpecId(nextSpecId);
    setGroupBuyMode(nextGroupBuyMode);
    setGroupBuyCode(nextGroupBuyCode);
    setSelectedCardId(null);
    setCardSelectFee(0);
    setQuantity(nextQuantity);
    setQueryPassword('');
    setUsePromoBalance(false);
    setMixed(false);
    setCustomInputs({});
    setSubmitError('');
    invalidateCouponState(true);
    invalidateRestockState(true);
    setTurnstileToken('');
    setTurnstileReset((n) => n + 1);
    setCanRecover(Boolean(readCheckoutProof(checkoutKey)));
  }, [
    checkoutKey,
    initialGroupBuyCode,
    initialSpecId,
    invalidateCouponState,
    invalidateRestockState,
    product,
    proofRef,
    setCanRecover,
  ]);

  useEffect(() => {
    return () => {
      checkoutSeqRef.current += 1;
      checkoutBusy.current = false;
    };
  }, []);

  const prevScopeForBusyRef = useRef(checkoutKey);
  useEffect(() => {
    if (prevScopeForBusyRef.current === checkoutKey) return;
    prevScopeForBusyRef.current = checkoutKey;
    checkoutSeqRef.current += 1;
    checkoutBusy.current = false;
    setSubmitting(false);
    invalidateRestockState(false);
  }, [checkoutKey, invalidateRestockState]);

  const isProductGroupBuyActive = Boolean(product.group_buy?.enabled && product.group_buy.price);
  const isProductCardSelectionAllowed = Boolean(product.allow_card_selection);
  useEffect(() => {
    if (pendingAutoResetRef.current?.scope === checkoutKey) return;
    if (product.specs.length > 0 && !product.specs.some((s) => s.id === selectedSpecId)) {
      invalidateRestockState(true);
      setSelectedSpecId(product.specs[0].id);
      setSelectedCardId(null);
      setCardSelectFee(0);
    }
    if (groupBuyMode !== 'regular' && !isProductGroupBuyActive) {
      invalidateCouponState(false);
      setGroupBuyMode('regular');
      setGroupBuyCode('');
    }
    if (selectedCardId !== null && !isProductCardSelectionAllowed) {
      setSelectedCardId(null);
      setCardSelectFee(0);
    }
  }, [
    checkoutKey,
    groupBuyMode,
    invalidateCouponState,
    invalidateRestockState,
    isProductCardSelectionAllowed,
    isProductGroupBuyActive,
    product.specs,
    selectedCardId,
    selectedSpecId,
  ]);

  const userId = user?.id ?? null;
  const userEmail = user?.email || '';
  const prevUserRef = useRef<{ id: number | null; email: string }>({ id: userId, email: userEmail });
  useEffect(() => {
    const prevUser = prevUserRef.current;
    if (prevUser.id !== userId) {
      prevUserRef.current = { id: userId, email: userEmail };
      // 会话切换（登录、退出或换号）会改变用户级优惠券配额与会员/代理单价，立即吊销前序会话在途/已应用优惠券并清空陈旧提交报错
      invalidateCouponState(false);
      setSubmitError('');
      if (prevUser.id !== null) {
        setUsePromoBalance(false);
        setMixed(false);
        const curEmail = contactEmailRef.current;
        if (!curEmail || curEmail === prevUser.email) {
          autoFilledEmailRef.current = userEmail || null;
          contactEmailRef.current = userEmail;
          setContactEmail(userEmail);
        }
        setRestockEmail((prev) => (!prev || prev === prevUser.email ? userEmail : prev));
        return;
      }
    }
    if (!userEmail) return;
    if (!contactEmailRef.current) {
      autoFilledEmailRef.current = userEmail;
      contactEmailRef.current = userEmail;
      setContactEmail(userEmail);
    }
    setRestockEmail((prev) => prev || userEmail);
  }, [invalidateCouponState, setRestockEmail, userId, userEmail]);

  const activeSpec = useMemo(
    () => product.specs.find((s) => s.id === selectedSpecId) || product.specs[0] || null,
    [product.specs, selectedSpecId]
  );
  const activeSpecStock = useMemo(() => resolveSpecStock(product, activeSpec), [product, activeSpec]);

  const { maxBuyQty } = resolveCheckoutQtyBounds({
    product,
    groupBuyMode,
    selectedCardId,
    activeSpecStock,
  });

  useEffect(() => {
    if (pendingAutoResetRef.current?.scope === checkoutKey) return;
    if (quantity < minBuyQty) setQuantity(minBuyQty);
    else if (activeSpecStock > 0 && quantity > maxBuyQty) setQuantity(maxBuyQty);
  }, [activeSpecStock, checkoutKey, maxBuyQty, minBuyQty, quantity]);

  const pricing = useCheckoutPricingPreview({
    product: { ...product, collector },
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
    onServerCouponInvalid: handleServerCouponInvalid,
  });

  useEffect(() => {
    void selectedSpecId;
    void quantity;
    void selectedCardId;
    invalidateCouponState(false);
  }, [invalidateCouponState, selectedSpecId, quantity, selectedCardId]);

  useEffect(() => {
    if (pricing.availablePayments.length === 0) return;
    if (pricing.availablePayments.some((p) => p.id === paymentMethod)) {
      hasResolvedInitialPaymentRef.current = true;
      return;
    }
    const preferred =
      pricing.availablePayments.find((p) => p.id !== 'balance') || pricing.availablePayments[0];
    if (!hasResolvedInitialPaymentRef.current) {
      autoInitPaymentRef.current = preferred.id;
      hasResolvedInitialPaymentRef.current = true;
    }
    setPaymentMethod(preferred.id);
  }, [pricing.availablePayments, paymentMethod]);

  const walletPart =
    user &&
    !collector &&
    paymentMethod !== 'balance' &&
    paymentMethod &&
    groupBuyMode === 'regular' &&
    !product.allow_card_selection &&
    user.balance > 0 &&
    user.balance < pricing.totalAmount &&
    !paymentRestriction(
      host.checkout?.protocol?.(paymentMethod) ?? paymentMethod.split('_')[0],
      BigInt(Math.round(pricing.totalAmount * 100) - Math.round(user.balance * 100)),
      {}
    )
      ? user.balance
      : 0;
  const handleApplyCoupon = () =>
    applyCouponWithContext({
      preCouponTotal: pricing.preCouponTotal,
      productId: product.id,
      specId: activeSpec?.id,
      quantity,
      selectedCardId: groupBuyMode === 'regular' ? (selectedCardId ?? undefined) : undefined,
      usePromoBalance,
      effectiveGroupBuyMode: pricing.effectiveGroupBuyMode,
      effectiveGroupBuyCode: pricing.effectiveGroupBuyCode,
      trimmedAccessCode: pricing.trimmedAccessCode,
    });

  latestActiveSpecIdRef.current = activeSpec?.id ?? '';

  const handleRestockSubscribe = () =>
    subscribeRestockWithContext({ productId: product.id, specId: activeSpec?.id });

  const clearCheckout = () => {
    resetCheckoutProof();
    setSubmitError('');
  };

  const acceptCheckout = (result: CheckoutResult) => {
    if (result.payment_intent?.status === 'expired') {
      clearCheckout();
      onRequirePayment(result.payment_intent);
      return;
    }
    if (!result.payment_intent || !['pending', 'paid'].includes(result.payment_intent.status)) {
      clearCheckout();
    }
    if (!result.requires_payment) onDelivered(result.order, result.balance);
    if (result.payment_intent && ['pending', 'paid'].includes(result.payment_intent.status)) {
      onRequirePayment(result.payment_intent);
    } else {
      notifyOrderCompletionToast(result.order, { isSignedIn: Boolean(user), sf });
    }
  };

  const handleRecoverCheckout = async () => {
    const proof = getProof();
    if (!proof || checkoutBusy.current) return;
    const reqScope = checkoutKey;
    const reqSeq = ++checkoutSeqRef.current;
    checkoutBusy.current = true;
    setSubmitting(true);
    setSubmitError('');
    toast.clearErrors();
    try {
      if (!user) {
        const receipt = guestReceipts().find(
          (row) => row.requestId === proof.idempotency_key.replace(/^ord_/, '') && row.sku === product.slug
        );
        if (receipt) {
          clearCheckout();
          void navigate(`/orders?shop=${encodeURIComponent(receipt.slug)}`);
        } else setSubmitError(sf.checkoutNotFound);
        return;
      }
      const result = await recoverCheckoutMutation.mutateAsync(proof);
      if (latestScopeRef.current !== reqScope || checkoutSeqRef.current !== reqSeq) {
        if (!result.found) saveCheckoutProof(reqScope, null);
        return;
      }
      if (result.found) {
        if (!result.requires_payment)
          updateCart(cart, product.slug, 'paid', proof.idempotency_key.replace(/^ord_/, ''));
        acceptCheckout(result);
      } else {
        resetCheckoutProof();
        setSubmitError(sf.checkoutNotFound);
        toast.error(sf.checkoutNotFound, { alertRole: false });
      }
    } catch (err) {
      if (
        (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) ||
        (err instanceof Error && err.message === 'BELOW_COST')
      ) {
        if (latestScopeRef.current === reqScope) resetCheckoutProof();
        else saveCheckoutProof(reqScope, null);
      }
      if (latestScopeRef.current !== reqScope || checkoutSeqRef.current !== reqSeq) return;
      const msg =
        err instanceof Error
          ? err.message === 'BELOW_COST'
            ? guestText.unavailablePrice
            : err.message
          : sf.errOrderFailed;
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      if (checkoutSeqRef.current === reqSeq) {
        checkoutBusy.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleCheckout = async (e: React.FormEvent<HTMLFormElement>): Promise<'busy' | 'settled'> => {
    e.preventDefault();
    if (checkoutBusy.current) return 'busy';
    const existingProof = getProof();
    const form = needsForm ? captureAnswers(e.currentTarget, purchaseFields.data) : undefined;
    if (form === null) {
      setSubmitError(guestText.invalid);
      return 'settled';
    }
    if (!existingProof && activeSpecStock < quantity) {
      const msg = fmt(sf.errLowSpecStock, { stock: activeSpecStock });
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
      return 'settled';
    }
    if (usePromoBalance && !pricing.promoUsedPreview) {
      setSubmitError(sf.errOrderFailed);
      return 'settled';
    }
    if (!pricing.availablePayments.some((method) => method.id === paymentMethod)) {
      setSubmitError(sf.checkoutNoPayment);
      toast.error(sf.checkoutNoPayment, { alertRole: false });
      return 'settled';
    }
    const reqScope = checkoutKey;
    const reqSeq = ++checkoutSeqRef.current;
    checkoutBusy.current = true;
    setSubmitError('');
    toast.clearErrors();
    setSubmitting(true);
    const proof = existingProof ?? createFreshCheckoutProof();
    if (!user) proof.guestSecret ??= crypto.randomUUID();
    const groupId = pricing.effectiveGroupBuyMode ? product.sale_id : undefined;
    if (groupId && !existingProof) proof.idempotency_key = `ord_${groupId}`;
    const requestId = proof.idempotency_key.replace(/^ord_/, '');
    const line = groupId ? undefined : cartItems(readCart(cart)).find((row) => row.sku === product.slug);
    try {
      if (line?.requestId) {
        void navigate(`/cart?shop=${bootstrap?.tenant.slug}`);
        return 'settled';
      }
      if (!existingProof && collector?.standby) {
        const t = collectionText[locale];
        if (
          !(await openConfirm({
            title: t.platform,
            description: t.switchPay,
            detail: collector.name,
            confirmLabel: t.platform,
            tone: 'accent',
          })) ||
          latestScopeRef.current !== reqScope ||
          checkoutSeqRef.current !== reqSeq
        )
          return 'settled';
      }
      persistProof(proof);
      if (readCheckoutProof(checkoutKey)?.idempotency_key !== proof.idempotency_key)
        throw new Error(sf.errOrderFailed);
      if (line && !updateCart(cart, product.slug, 'pending', requestId)) {
        void navigate(`/cart?shop=${bootstrap?.tenant.slug}`);
        return 'settled';
      }
      if (!user) {
        if (
          !proof.guestSecret ||
          product.require_login ||
          groupId ||
          quantity !== 1 ||
          selectedCardId !== null ||
          usePromoBalance ||
          Object.keys(customInputs).length
        )
          throw new Error('INVALID');
        const entry = await guestCheckout({
          command: {
            requestId: proof.idempotency_key.replace(/^ord_/, ''),
            sku: product.slug,
            collector: collector?.id,
            acceptStandby: collector?.standby ? (true as const) : undefined,
            expectedCents: String(Math.round(pricing.totalAmount * 100)),
            instant: product.delivery_type === 'auto',
            coupon: appliedCoupon?.code,
            form,
          },
          method: paymentMethod,
          email: contactEmail,
          password: queryPassword,
          secret: proof.guestSecret,
        });
        if (latestScopeRef.current === reqScope && checkoutSeqRef.current === reqSeq) {
          clearCheckout();
          setQueryPassword('');
          void navigate(`/orders?shop=${encodeURIComponent(entry.slug)}`);
        }
        return 'settled';
      }
      const payload = {
        product_id: product.id,
        instant: product.delivery_type === 'auto',
        sku: product.slug,
        collector: collector?.id,
        acceptStandby: collector?.standby ? (true as const) : undefined,
        expectedCents: String(
          Math.round(pricing.totalAmount * 100) + Math.round(pricing.promoUsedPreview * 100)
        ),
        saleId: groupId,
        spec_id: activeSpec?.id,
        quantity,
        contact_email: contactEmail,
        form,
        payment_method: paymentMethod,
        coupon_code: appliedCoupon?.code,
        promoCents:
          usePromoBalance && pricing.promoUsedPreview > 0
            ? String(Math.round(pricing.promoUsedPreview * 100))
            : undefined,
        walletCents: mixed && walletPart ? String(Math.round(walletPart * 100)) : undefined,
        custom_inputs: customInputs,
        ...proof,
        turnstile_token: !user && turnstileToken ? turnstileToken : undefined,
        access_code: pricing.trimmedAccessCode,
        group_buy_mode: pricing.effectiveGroupBuyMode,
        group_buy_code: pricing.effectiveGroupBuyCode,
        selected_card_id:
          isProductCardSelectionAllowed && !pricing.effectiveGroupBuyMode && selectedCardId
            ? selectedCardId
            : undefined,
      };
      // 购买表单可能包含收货信息，避免在 React Query 的 mutation 记录中保留原文。
      const res = form
        ? await ordersApi.createOrder(payload)
        : await createOrderMutation.mutateAsync(payload);
      if (line && !res.requires_payment) updateCart(cart, product.slug, 'paid', requestId);
      if (latestScopeRef.current !== reqScope || checkoutSeqRef.current !== reqSeq) {
        if (!res.payment_intent || !['pending', 'paid'].includes(res.payment_intent.status)) {
          saveCheckoutProof(reqScope, null);
        }
        return 'settled';
      }
      acceptCheckout(res);
      return 'settled';
    } catch (err) {
      if (
        (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) ||
        (err instanceof Error && err.message === 'BELOW_COST')
      ) {
        if (latestScopeRef.current === reqScope) resetCheckoutProof();
        else saveCheckoutProof(reqScope, null);
      }
      if (latestScopeRef.current !== reqScope || checkoutSeqRef.current !== reqSeq) return 'settled';
      if (
        line &&
        ((!user && !guestReceipts().some((r) => r.requestId === requestId)) ||
          (err instanceof Error &&
            ['INVALID', 'FORBIDDEN', 'STORAGE', 'OUT_OF_STOCK', 'INSUFFICIENT', 'BELOW_COST'].includes(
              err.message
            )))
      )
        updateCart(cart, product.slug, 'release', requestId);
      const msg =
        err instanceof Error && err.message === 'BELOW_COST'
          ? guestText.unavailablePrice
          : user
            ? err instanceof Error
              ? err.message
              : sf.errOrderFailed
            : err instanceof Error && err.message === 'STORAGE'
              ? guestText.storage
              : guestReceipts().some(
                    (row) =>
                      row.requestId === proof.idempotency_key.replace(/^ord_/, '') && row.sku === product.slug
                  )
                ? guestText.pending
                : guestText.invalid;
      setSubmitError(msg);
      toast.error(msg, { alertRole: false });
      return 'settled';
    } finally {
      if (checkoutSeqRef.current === reqSeq) {
        checkoutBusy.current = false;
        setTurnstileToken('');
        setTurnstileReset((n) => n + 1);
        setSubmitting(false);
      }
    }
  };

  const handleSetSelectedSpecId = (next: SetStateAction<string>) => {
    const prev = selectedSpecIdRef.current;
    const resolved = typeof next === 'function' ? next(prev) : next;
    if (resolved === prev) return;
    selectedSpecIdRef.current = resolved;
    setSelectedSpecId(resolved);
    invalidateRestockState(true);
    setSubmitError('');
    setSelectedCardId(null);
    setCardSelectFee(0);
  };

  const handleSetContactEmail = (next: SetStateAction<string>) => {
    autoFilledEmailRef.current = null;
    setContactEmail(next);
  };

  const handleSetPaymentMethod = (next: SetStateAction<string>) => {
    autoInitPaymentRef.current = null;
    hasResolvedInitialPaymentRef.current = true;
    setPaymentMethod(next);
  };

  return {
    needsForm,
    purchaseFields,
    selectedSpecId,
    setSelectedSpecId: handleSetSelectedSpecId,
    groupBuyMode,
    groupBuyCode,
    selectGroupBuyMode: (nextMode: 'regular' | 'start' | 'join', code?: string) => {
      const nextCode = nextMode === 'join' ? (code ?? groupBuyCode) : '';
      if (nextMode !== groupBuyMode || nextCode !== groupBuyCode) {
        invalidateCouponState(false);
        setSubmitError('');
      }
      setGroupBuyMode(nextMode);
      if (nextMode === 'join' && code !== undefined) setGroupBuyCode(code);
      else if (nextMode !== 'join') setGroupBuyCode('');
      if (nextMode !== 'regular') {
        setQuantity(1);
        setSelectedCardId(null);
        setCardSelectFee(0);
      }
    },
    selectedCardId,
    cardSelectFee: pricing.effectiveSelectFee,
    selectCard: (cardId: number | null, fee: number) => {
      setSubmitError('');
      setSelectedCardId(cardId);
      setCardSelectFee(cardId ? Math.max(0, fee) : 0);
      if (cardId !== null) setQuantity(1);
    },
    quantity,
    setQuantity,
    contactEmail,
    setContactEmail: handleSetContactEmail,
    queryPassword,
    setQueryPassword,
    paymentMethod,
    setPaymentMethod: (id: string) => {
      setMixed(false);
      handleSetPaymentMethod(id);
    },
    mixed,
    setMixed,
    walletPart,
    allowCredit,
    usePromoBalance,
    setUsePromoBalance,
    customInputs,
    setCustomInputs,
    submitting,
    submitError,
    turnstileReset,
    setTurnstileToken,
    couponInput,
    setCouponInput,
    appliedCoupon,
    couponError,
    setCouponError,
    validatingCoupon,
    restockEmail,
    setRestockEmail,
    restockDoneMsg,
    restockLoading,
    activeSpec,
    activeSpecStock,
    minBuyQty,
    maxBuyQty,
    userIsAgent: pricing.userIsAgent,
    agentTier: pricing.agentTier,
    retailUnitPrice: pricing.retailUnitPrice,
    tierRules: pricing.tierRules,
    bulkDisplayTiers: pricing.bulkDisplayTiers,
    unitEval: pricing.unitEval,
    unitPrice: pricing.unitPrice,
    promoUsedPreview: pricing.promoUsedPreview,
    totalAmount: pricing.totalAmount,
    paymentFeeRatePct: pricing.paymentFeeRatePct,
    paymentFeeAmount: pricing.paymentFeeAmount,
    payableWithFee: pricing.payableWithFee,
    totalSaved: pricing.totalSaved,
    balanceInsufficient: pricing.balanceInsufficient,
    availablePayments: pricing.availablePayments,
    blockedPayments: pricing.blockedPayments,
    handleApplyCoupon,
    handleRestockSubscribe,
    handleCheckout,
    handleRecoverCheckout,
    startNewCheckout: () => !checkoutBusy.current && clearCheckout(),
    canRecover,
  };
}
