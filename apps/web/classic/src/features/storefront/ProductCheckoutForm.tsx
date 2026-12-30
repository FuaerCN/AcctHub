/**
 * 商品详情页右侧吸顶下单与收银台配置表单
 */

import { Minus, Plus } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import type { PublicGroupBuySessionDto } from '../../../shared/contracts/commerce.contract';
import { resolveLocalizedField } from '../../../shared/domain/i18n';
import { discountDisplay, formatYuanPrice } from '../../../shared/domain/money';
import { openConfirm } from '../../components/ConfirmDialog';
import { fmt, useI18n } from '../../i18n';

import { collectionText } from '../../i18n/collection';
import { creditNotice, fundsText } from '../../i18n/funds';
import { useExtensionsI18n } from '../../i18n/namespaces/extensions';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { useDisplayCurrency } from '../../lib/currency';
import { toast } from '../../lib/toast';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, Product, UserProfile } from '../../types';
import { guestMessages } from './guest-messages';
import { ProductBulkPromoBox } from './ProductBulkPromoBox';
import { ProductPaymentSection } from './ProductPaymentSection';
import { ProductSpecSelector } from './ProductSpecSelector';
import { PurchaseFields } from './PurchaseFields';
import { useProductCheckout } from './useProductCheckout';
export interface MobileCheckoutSummary {
  payableAmount: number;
  specName: string;
  quantity: number;
  stock: number;
}

const LazyGroupBuySelector = lazy(() =>
  import('../commerce/ProductCommerceWidgets').then((m) => ({ default: m.GroupBuySelector }))
);
const LazyCardSelectionPicker = lazy(() =>
  import('../commerce/CardSelectionPicker').then((m) => ({ default: m.CardSelectionPicker }))
);
const LazyTurnstileWidget = lazy(() =>
  import('../../components/TurnstileWidget').then((m) => ({ default: m.TurnstileWidget }))
);

interface ProductCheckoutFormProps {
  product: Product;
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  initialSpecId?: string;
  accessCode?: string;
  openGroupBuys?: PublicGroupBuySessionDto[];
  initialGroupBuyCode?: string;
  paidResetSignal?: number;
  onOpenAuth: () => void;
  onDelivered: (order: OrderRecord, balance?: number) => void;
  onRequirePayment: (intent: PaymentIntentInfo) => void;
  onSummaryChange?: (summary: MobileCheckoutSummary) => void;
}

export function ProductCheckoutForm({
  product,
  bootstrap,
  user,
  initialSpecId,
  accessCode,
  openGroupBuys = [],
  initialGroupBuyCode,
  paidResetSignal = 0,
  onOpenAuth,
  onDelivered,
  onRequirePayment,
  onSummaryChange,
}: ProductCheckoutFormProps) {
  const { locale } = useI18n();
  const sf = useStorefrontI18n();
  const parties = collectionText[locale],
    seller = bootstrap?.tenant?.brandName || parties.own;

  const pc = useExtensionsI18n();
  const rf = useRiskControlI18n();
  const { currency, formatMoney } = useDisplayCurrency();
  const fmtPrice = (cny: number) => (currency === 'CNY' ? formatYuanPrice(cny) : formatMoney(cny));
  const c = useProductCheckout({
    product,
    bootstrap,
    user,
    initialSpecId,
    accessCode,
    initialGroupBuyCode,
    paidResetSignal,
    onDelivered,
    onRequirePayment,
  });
  const productRequiresLogin = !user && (Boolean(product.require_login) || c.groupBuyMode !== 'regular');
  const guestRequiresLogin = productRequiresLogin;
  const collector = c.appliedCoupon ? c.appliedCoupon.collector : product.collector;
  const guestText = guestMessages(locale);

  const applyCouponRef = useRef(c.handleApplyCoupon);
  applyCouponRef.current = c.handleApplyCoupon;
  const restockSubRef = useRef(c.handleRestockSubscribe);
  restockSubRef.current = c.handleRestockSubscribe;
  const setCouponInput = c.setCouponInput;
  const setCouponError = c.setCouponError;

  const handleCouponInputChange = useCallback(
    (val: string) => {
      setCouponInput(val);
      setCouponError('');
    },
    [setCouponError, setCouponInput]
  );
  const handleApplyCoupon = useCallback(() => {
    void applyCouponRef.current();
  }, []);
  const handleRestockSubscribe = useCallback(() => {
    void restockSubRef.current();
  }, []);
  const minBuyQtyRef = useRef(c.minBuyQty);
  minBuyQtyRef.current = c.minBuyQty;
  const maxBuyQtyRef = useRef(c.maxBuyQty);
  maxBuyQtyRef.current = c.maxBuyQty;
  const setQuantity = c.setQuantity;
  const handleSelectBulkQty = useCallback(
    (q: number) => {
      setQuantity(Math.min(maxBuyQtyRef.current, Math.max(minBuyQtyRef.current, q)));
    },
    [setQuantity]
  );
  const appliedBulkTier = useMemo(
    () => c.bulkDisplayTiers.find((tier) => tier.min_qty === c.unitEval.appliedBulkTier?.min_qty) ?? null,
    [c.bulkDisplayTiers, c.unitEval.appliedBulkTier?.min_qty]
  );

  const summaryCbRef = useRef(onSummaryChange);
  summaryCbRef.current = onSummaryChange;
  const activeSpecLabel = resolveLocalizedField({
    locale,
    baseZh: c.activeSpec?.name || '',
    legacyEn: c.activeSpec?.name_en,
    field: 'title',
  });
  useEffect(() => {
    summaryCbRef.current?.({
      payableAmount: c.payableWithFee,
      specName: activeSpecLabel,
      quantity: c.quantity,
      stock: c.activeSpecStock,
    });
  }, [activeSpecLabel, c.activeSpecStock, c.payableWithFee, c.quantity]);

  const hasGroupBuy = Boolean(product.group_buy?.enabled && product.group_buy.price);
  const hasCardSelection = c.groupBuyMode === 'regular' && Boolean(product.allow_card_selection);
  const shouldMountTurnstile = Boolean(
    !user &&
      c.activeSpecStock > 0 &&
      bootstrap?.security?.turnstile_enabled &&
      bootstrap?.security?.turnstile_site_key
  );

  const handleFormSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (c.submitting) {
      e.preventDefault();
      return;
    }
    if (guestRequiresLogin) {
      e.preventDefault();
      if (c.groupBuyMode !== 'regular') {
        void import('../../i18n/namespaces/commerce')
          .then((m) => m.preloadCommerceI18n(locale))
          .then((cm) => toast.warning(cm.groupBuyLoginHint))
          .catch(() => toast.warning(sf.guestLoginRequiredToast));
      } else {
        toast.warning(productRequiresLogin ? rf.prodLoginOnlyHint : sf.guestLoginRequiredToast);
      }
      onOpenAuth();
      return;
    }

    void c.handleCheckout(e);
  };

  return (
    <aside className="lg:col-span-5 xl:col-span-4 lg:sticky lg:top-20">
      <form onSubmit={handleFormSubmit} className="paper-card rounded-2xl p-6 space-y-5">
        <div
          className="flex items-end justify-between gap-2 pb-4 border-b"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <div className="text-[11px] font-medium" style={{ color: 'var(--ink-muted)' }}>
              {c.userIsAgent
                ? c.agentTier
                  ? fmt(sf.cardTierDiscount, {
                      tier: c.agentTier.name,
                      ...discountDisplay(c.agentTier.discount_rate),
                    })
                  : sf.agentPriceLabel
                : sf.specUnitPriceLabel}
            </div>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="font-mono-num text-3xl font-semibold" style={{ color: 'var(--ink-primary)' }}>
                {fmtPrice(c.unitPrice)}
              </span>
              {c.activeSpec?.original_price && c.activeSpec.original_price > c.unitPrice && (
                <span className="font-mono-num text-sm line-through" style={{ color: 'var(--ink-muted)' }}>
                  {fmtPrice(c.activeSpec.original_price)}
                </span>
              )}
            </div>
            {(() => {
              const activeMemberPrice = c.activeSpec?.member_price ?? product.member_price;
              if (!activeMemberPrice || activeMemberPrice >= c.retailUnitPrice) return null;
              return (
                <div className="text-[11px] font-medium mt-1" style={{ color: 'var(--success)' }}>
                  {user ? (
                    pc.memberPriceActiveHint
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenAuth}
                      className="underline cursor-pointer font-semibold"
                      style={{ color: 'var(--success)' }}
                    >
                      {fmt(pc.memberPriceLoginHint, { price: fmtPrice(activeMemberPrice) })}
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
          <span
            className="text-xs font-medium px-2.5 py-1 rounded-full font-mono-num"
            style={{
              backgroundColor: c.activeSpecStock > 0 ? 'var(--success-soft)' : 'var(--danger-soft)',
              color: c.activeSpecStock > 0 ? 'var(--success)' : 'var(--danger)',
            }}
          >
            {c.activeSpecStock > 0 ? `${sf.inStockPrefix} ${c.activeSpecStock}` : sf.outOfStockBadge}
          </span>
        </div>

        <ProductSpecSelector
          specs={product.specs}
          stockMode={product.stock_mode}
          deliveryType={product.delivery_type}
          specStock={product.spec_stock}
          activeSpecId={c.activeSpec?.id}
          onSelectSpec={c.setSelectedSpecId}
        />

        {/* 拼团合租模式与公开拼团选择 */}
        {hasGroupBuy && (
          <Suspense fallback={null}>
            <LazyGroupBuySelector
              config={product.group_buy}
              openSessions={openGroupBuys}
              mode={c.groupBuyMode}
              selectedCode={c.groupBuyCode}
              isSignedIn={Boolean(user)}
              onSelectMode={c.selectGroupBuyMode}
            />
          </Suspense>
        )}

        {/* 卡密预选选号器 */}
        {hasCardSelection && (
          <Suspense fallback={null}>
            <LazyCardSelectionPicker
              productId={product.id}
              specId={c.activeSpec?.id || 'default'}
              enabled
              selectedCardId={c.selectedCardId}
              onSelect={c.selectCard}
            />
          </Suspense>
        )}

        {/* 购买数量 */}
        <div className="flex items-center justify-between">
          <div>
            <span className="text-xs font-semibold">{sf.quantityTitle}</span>
            <span className="ml-2 text-[11px] font-mono-num" style={{ color: 'var(--ink-muted)' }}>
              {c.minBuyQty > 1 ? `${fmt(rf.prodMinQtyHint, { min: c.minBuyQty })} · ` : ''}(max {c.maxBuyQty})
            </span>
          </div>
          <fieldset
            aria-label={sf.quantityTitle}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' && c.activeSpecStock > 0) {
                e.preventDefault();
                c.setQuantity((q) => Math.min(c.maxBuyQty, q + 1));
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                c.setQuantity((q) => Math.max(c.minBuyQty, q - 1));
              }
            }}
            className="inline-flex items-center rounded-xl border overflow-hidden p-0 m-0 min-w-0"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <button
              type="button"
              disabled={c.quantity <= c.minBuyQty}
              onClick={() => c.setQuantity((q) => Math.max(c.minBuyQty, q - 1))}
              className="min-w-10 min-h-9 px-3 py-1.5 inline-flex items-center justify-center cursor-pointer disabled:opacity-35 touch-manipulation"
              aria-label={sf.decQtyAria}
            >
              <Minus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <span aria-live="polite" aria-atomic="true" className="px-4 font-mono-num text-sm font-semibold">
              {c.quantity}
            </span>
            <button
              type="button"
              disabled={c.quantity >= c.maxBuyQty || c.activeSpecStock <= 0}
              onClick={() => c.setQuantity((q) => Math.min(c.maxBuyQty, q + 1))}
              className="min-w-10 min-h-9 px-3 py-1.5 inline-flex items-center justify-center cursor-pointer disabled:opacity-35 touch-manipulation"
              aria-label={sf.incQtyAria}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </fieldset>
        </div>

        <ProductBulkPromoBox
          maxBuyQty={c.maxBuyQty}
          tiers={c.bulkDisplayTiers}
          quantity={c.quantity}
          appliedBulkTier={appliedBulkTier}
          nextBulkTier={c.unitEval.nextBulkTier}
          user={c.allowCredit ? user : null}
          usePromoBalance={c.usePromoBalance}
          promoUsedPreview={c.promoUsedPreview}
          onSelectQty={handleSelectBulkQty}
          onTogglePromoBalance={c.setUsePromoBalance}
        />
        {c.usePromoBalance && !c.promoUsedPreview && (
          <p role="status" className="text-xs text-[var(--ink-muted)]">
            {creditNotice[locale]}
          </p>
        )}
        {c.canRecover && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded-xl border px-4 py-2 text-sm"
              disabled={c.submitting}
              onClick={() => void c.handleRecoverCheckout()}
            >
              {sf.checkoutRestore}
            </button>
            <button
              type="button"
              className="px-2 py-2 text-sm underline"
              disabled={c.submitting}
              onClick={async () => {
                if (
                  await openConfirm({
                    title: sf.checkoutStartNew,
                    description: sf.checkoutStartNewConfirm,
                    confirmLabel: sf.checkoutStartNew,
                    tone: 'accent',
                  })
                ) {
                  c.startNewCheckout();
                }
              }}
            >
              {sf.checkoutStartNew}
            </button>
          </div>
        )}

        {/* 动态自定义表单字段 */}
        {product.custom_fields.map((field) => (
          <div key={field.key}>
            <label htmlFor={`cf-${field.key}`} className="block text-xs font-semibold mb-1">
              {resolveLocalizedField({
                locale,
                baseZh: field.label,
                legacyEn: field.label_en,
                field: 'title',
              })}
              {field.required && (
                <span aria-hidden="true" style={{ color: 'var(--accent)' }}>
                  {' '}
                  *
                </span>
              )}
            </label>
            {field.type === 'select' && Array.isArray(field.options) && field.options.length > 0 ? (
              <select
                id={`cf-${field.key}`}
                required={field.required}
                value={c.customInputs[field.key] || ''}
                onChange={(e) => c.setCustomInputs((prev) => ({ ...prev, [field.key]: e.target.value }))}
                className="acct-input"
              >
                <option value="">{field.placeholder || '--'}</option>
                {field.options.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`cf-${field.key}`}
                type={field.type === 'email' ? 'email' : 'text'}
                required={field.required}
                placeholder={field.placeholder}
                value={c.customInputs[field.key] || ''}
                onChange={(e) => c.setCustomInputs((prev) => ({ ...prev, [field.key]: e.target.value }))}
                className="acct-input"
              />
            )}
          </div>
        ))}

        {c.needsForm && <PurchaseFields query={c.purchaseFields} />}
        {/* 收货与查单信息 */}
        {!user && !guestRequiresLogin && (
          <>
            <div>
              <label htmlFor="order-email" className="block text-xs font-semibold mb-1">
                {sf.contactEmailLabel} <span style={{ color: 'var(--accent)' }}>*</span>
              </label>
              <span
                id="order-email-hint"
                className="block text-[11px] mb-1"
                style={{ color: 'var(--ink-muted)' }}
              >
                {guestText.email}
              </span>
              <input
                id="order-email"
                data-guest-email=""
                maxLength={254}
                type="email"
                required
                autoComplete="email"
                value={c.contactEmail}
                onChange={(e) => c.setContactEmail(e.target.value)}
                aria-describedby="order-email-hint"
                data-error="order-email-err"
                placeholder="you@example.com"
                className="acct-input"
              />
              <div id="order-email-err" className="acct-field-error">
                <span role="img" aria-label={sf.errIconAria}>
                  !
                </span>{' '}
                {sf.contactEmailInvalid}
              </div>
            </div>

            <div>
              <label htmlFor="order-pass" className="block text-xs font-semibold mb-1">
                {sf.queryPasswordLabel}
              </label>
              <input
                id="order-pass"
                data-guest-password=""
                type="password"
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={c.queryPassword}
                onChange={(e) => c.setQueryPassword(e.target.value)}
                placeholder={guestText.password}
                title={guestText.password}
                className="acct-input"
              />
            </div>
          </>
        )}
        <section
          data-collector={collector?.id ?? 'self'}
          className="rounded-xl p-3 space-y-1 text-xs break-words bg-[var(--bg-subtle)]"
        >
          <p>
            {parties.seller} · <strong>{seller}</strong>
          </p>
          <p>
            {parties.collector} · <strong>{collector?.name || seller}</strong>
          </p>
          {collector && <p className="text-[var(--ink-muted)]">{parties.channel}</p>}
        </section>
        <ProductPaymentSection
          availablePayments={c.availablePayments}
          blockedPayments={c.blockedPayments}
          walletOption={
            c.walletPart > 0 ? (
              <label className="flex flex-wrap gap-2 items-center text-sm rounded-xl border border-[var(--border-color)] p-3">
                <input
                  type="checkbox"
                  data-wallet-part={c.walletPart}
                  className="accent-[var(--accent)]"
                  checked={c.mixed}
                  onChange={(e) => c.setMixed(e.currentTarget.checked)}
                />
                {fundsText[locale][0]} {fmtPrice(c.walletPart)}
                {c.mixed && (
                  <span className="w-full text-xs text-[var(--ink-muted)]">
                    {fundsText[locale][1]} {fmtPrice(c.totalAmount - c.walletPart)} · {fundsText[locale][4]}
                  </span>
                )}
              </label>
            ) : null
          }
          paymentMethod={c.paymentMethod}
          user={user}
          agentTier={c.agentTier}
          couponInput={c.couponInput}
          appliedCoupon={c.appliedCoupon}
          couponError={c.couponError}
          validatingCoupon={c.validatingCoupon}
          retailUnitPrice={c.retailUnitPrice}
          quantity={c.quantity}
          totalSaved={c.totalSaved}
          promoUsedPreview={c.promoUsedPreview}
          totalAmount={c.totalAmount}
          paymentFeeRatePct={c.paymentFeeRatePct}
          paymentFeeAmount={c.paymentFeeAmount}
          payableWithFee={c.payableWithFee}
          balanceInsufficient={Boolean(c.balanceInsufficient)}
          submitError={c.submitError}
          guestRequiresLogin={guestRequiresLogin}
          guestLoginReason={productRequiresLogin ? rf.prodLoginOnlyHint : undefined}
          activeSpecStock={c.activeSpecStock}
          restockEmail={c.restockEmail}
          restockDoneMsg={c.restockDoneMsg}
          restockLoading={c.restockLoading}
          submitting={c.submitting}
          onSelectPayment={c.setPaymentMethod}
          onOpenAuth={onOpenAuth}
          onCouponInputChange={handleCouponInputChange}
          onApplyCoupon={handleApplyCoupon}
          onRestockEmailChange={c.setRestockEmail}
          onRestockSubscribe={handleRestockSubscribe}
        />
        {shouldMountTurnstile && (
          <Suspense fallback={null}>
            <LazyTurnstileWidget
              enabled={bootstrap?.security?.turnstile_enabled}
              siteKey={bootstrap?.security?.turnstile_site_key}
              action="order_create"
              resetSignal={c.turnstileReset}
              onToken={c.setTurnstileToken}
            />
          </Suspense>
        )}
      </form>
    </aside>
  );
}
