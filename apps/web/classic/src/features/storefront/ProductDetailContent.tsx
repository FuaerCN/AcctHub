/**
 * 商品详情页左侧主体内容区：核心指标、售后质保、风控提示、席位视图、API 算力测算器、富文本详情与 FAQ
 */

import { Cpu, HelpCircle, ShieldAlert, ShieldCheck, ShieldOff, Users } from 'lucide-react';
import { lazy, memo, Suspense, useState } from 'react';
import { BUSINESS_LIMITS } from '../../../shared/constants/limits';
import { resolveLocalizedField } from '../../../shared/domain/i18n';
import { formatWarrantyTypeShort } from '../../../shared/domain/warranty';
import { BrandBadge } from '../../components/BrandIcon';
import { fmt, useI18n } from '../../i18n';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { useDisplayCurrency } from '../../lib/currency';
import type { Product } from '../../types';

const LazyFlashSaleBanner = lazy(() =>
  import('../commerce/FlashSaleBanner').then((m) => ({ default: m.FlashSaleBanner }))
);
const LazyBundleItemsBox = lazy(() =>
  import('../commerce/ProductCommerceWidgets').then((m) => ({ default: m.BundleItemsBox }))
);
const LazyRichContentRenderer = lazy(() =>
  import('../../components/RichContentRenderer').then((m) => ({ default: m.RichContentRenderer }))
);

const ApiCostEstimator = memo(function ApiCostEstimator() {
  const sf = useStorefrontI18n();
  const { formatMoney } = useDisplayCurrency();
  const [monthlyMillions, setMonthlyMillions] = useState(12);
  const officialApiCost = Number((monthlyMillions * 9.5).toFixed(0));
  const poolApiCost = Number((officialApiCost * 0.52).toFixed(0));

  return (
    <div
      className="mt-6 p-5 rounded-2xl border"
      style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Cpu className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          {sf.apiCalcTitle}
        </div>
        <span className="text-xs font-mono-num font-semibold" style={{ color: 'var(--accent)' }}>
          {fmt(sf.apiCalcMonthly, { millions: monthlyMillions })}
        </span>
      </div>
      <input
        type="range"
        min={2}
        max={100}
        step={2}
        value={monthlyMillions}
        onChange={(e) => setMonthlyMillions(Number(e.target.value))}
        className="w-full cursor-pointer"
        aria-label={sf.apiCalcSliderAria}
      />
      <div className="grid grid-cols-3 gap-3 mt-4 text-xs">
        <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--bg-surface)' }}>
          <div style={{ color: 'var(--ink-muted)' }}>{sf.apiCalcOfficial}</div>
          <div className="font-mono-num text-base font-semibold mt-0.5 line-through">
            {formatMoney(officialApiCost)}
          </div>
        </div>
        <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--accent-soft)' }}>
          <div style={{ color: 'var(--accent)' }}>{sf.apiCalcHubPool}</div>
          <div className="font-mono-num text-base font-semibold mt-0.5" style={{ color: 'var(--accent)' }}>
            {formatMoney(poolApiCost)}
          </div>
        </div>
        <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--success-soft)' }}>
          <div style={{ color: 'var(--success)' }}>{sf.apiCalcSaved}</div>
          <div className="font-mono-num text-base font-semibold mt-0.5" style={{ color: 'var(--success)' }}>
            {formatMoney(officialApiCost - poolApiCost)}
          </div>
        </div>
      </div>
    </div>
  );
});

interface ProductDetailContentProps {
  product: Product;
}

export const ProductDetailContent = memo(function ProductDetailContent({
  product,
}: ProductDetailContentProps) {
  const { locale } = useI18n();
  const sf = useStorefrontI18n();
  const displayTitle = resolveLocalizedField({
    locale,
    baseZh: product.title,
    legacyEn: product.title_en,
    translationsJson: product.translations_json,
    field: 'title',
  });
  const displaySubtitle = resolveLocalizedField({
    locale,
    baseZh: product.subtitle,
    legacyEn: product.subtitle_en,
    translationsJson: product.translations_json,
    field: 'subtitle',
  });
  const hasFlashSale = Boolean(product.flash_sale);
  const hasBundleItems = Boolean(product.bundle_items && product.bundle_items.length > 0);
  const hasDetailMarkdown = Boolean(product.detail_markdown?.trim());

  return (
    <article className="lg:col-span-7 xl:col-span-8 space-y-6">
      {hasFlashSale && (
        <Suspense fallback={null}>
          <LazyFlashSaleBanner flashSale={product.flash_sale} />
        </Suspense>
      )}
      <div className="paper-card rounded-2xl p-6 sm:p-8">
        <div className="flex items-start gap-4">
          <BrandBadge
            cover={product.cover}
            icon={product.icon_key}
            accentColor={product.accent_color}
            size="lg"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap gap-1.5 mb-2">
              {product.tags.map((tag) => (
                <span
                  key={tag}
                  className="text-[11px] px-2.5 py-0.5 rounded-md font-medium"
                  style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
                >
                  {tag}
                </span>
              ))}
            </div>
            <h1 className="font-editorial text-2xl sm:text-3xl font-semibold leading-snug">{displayTitle}</h1>
            <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
              {displaySubtitle}
            </p>
          </div>
        </div>

        {/* 核心属性指标栏 */}
        <div
          className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-6 pt-5 border-t text-center"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--bg-canvas)' }}>
            <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {sf.deliveryMethod}
            </div>
            <div className="text-sm font-semibold mt-0.5">
              {product.delivery_type === 'api_key'
                ? sf.deliveryApiKey
                : product.delivery_type === 'manual'
                  ? sf.deliveryManual
                  : sf.deliveryAutoCard}
            </div>
          </div>
          <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--bg-canvas)' }}>
            <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {sf.warrantyAttr}
            </div>
            <div
              className="text-sm font-semibold mt-0.5"
              style={{ color: product.warranty_type === 'none' ? 'var(--ink-muted)' : 'var(--success)' }}
            >
              {formatWarrantyTypeShort(product.warranty_type, product.warranty_days)}
            </div>
          </div>
          <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--bg-canvas)' }}>
            <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {sf.liveStock}
            </div>
            <div
              className="text-sm font-mono-num font-semibold mt-0.5"
              style={{ color: product.available_stock <= 0 ? 'var(--danger)' : 'var(--success)' }}
            >
              {product.stock_label} ({product.available_stock})
            </div>
          </div>
          <div className="p-3 rounded-xl" style={{ backgroundColor: 'var(--bg-canvas)' }}>
            <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {sf.totalDelivered}
            </div>
            <div className="text-sm font-mono-num font-semibold mt-0.5">
              {product.sales_count} {sf.salesUnit}
            </div>
          </div>
        </div>

        <details className="mt-4 rounded-xl border border-[var(--border-color)] px-4 py-3 text-sm leading-relaxed">
          <summary className="cursor-pointer font-medium">{instructions[locale][0]}</summary>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-[var(--ink-muted)]">
            <li>{instructions[locale][1]}</li>
            <li>{instructions[locale][product.delivery_type === 'manual' ? 3 : 2]}</li>
            <li>{instructions[locale][4]}</li>
          </ol>
        </details>

        {/* 组合套餐子商品清单 */}
        {hasBundleItems && (
          <Suspense fallback={null}>
            <LazyBundleItemsBox items={product.bundle_items} />
          </Suspense>
        )}

        {/* 售后质保说明横幅 */}
        <div
          className="mt-5 p-4 rounded-2xl border flex items-start gap-3"
          style={{
            backgroundColor: product.warranty_type === 'none' ? 'var(--bg-canvas)' : 'var(--success-soft)',
            borderColor:
              product.warranty_type === 'none'
                ? 'var(--border-color)'
                : 'color-mix(in srgb, var(--success) 32%, transparent)',
          }}
        >
          {product.warranty_type === 'none' ? (
            <ShieldOff className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'var(--ink-muted)' }} />
          ) : (
            <ShieldCheck className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'var(--success)' }} />
          )}
          <div className="min-w-0">
            <span
              className="text-xs font-semibold"
              style={{ color: product.warranty_type === 'none' ? 'var(--ink-secondary)' : 'var(--success)' }}
            >
              {sf.warrantyTitlePrefix} ·{' '}
              {formatWarrantyTypeShort(product.warranty_type, product.warranty_days)}
            </span>
            <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--ink-primary)' }}>
              {product.warranty_summary ||
                (product.warranty_type === 'none' ? sf.warrantyNoneDefault : sf.warrantyAutoDefault)}
            </p>
          </div>
        </div>

        {/* 风控提示卡片 */}
        {product.risk_notice && (
          <div
            className="mt-6 p-4 rounded-2xl border flex items-start gap-3"
            style={{
              backgroundColor: 'var(--warning-soft)',
              borderColor: 'color-mix(in srgb, var(--warning) 35%, transparent)',
            }}
          >
            <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'var(--warning)' }} />
            <div>
              <div className="text-xs font-semibold" style={{ color: 'var(--warning)' }}>
                {sf.riskNoticeTitle}
              </div>
              <p className="text-xs mt-1 leading-relaxed" style={{ color: 'var(--ink-primary)' }}>
                {product.risk_notice}
              </p>
            </div>
          </div>
        )}

        {/* 精品车队实时席位视图 */}
        {product.stock_mode === 'seats' && product.seat_total > 0 && (
          <div
            className="mt-6 p-5 rounded-2xl border"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Users className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                {sf.fleetSeatsTitle}
              </div>
              <span className="text-xs font-mono-num" style={{ color: 'var(--success)' }}>
                {fmt(sf.fleetSeatsAvail, {
                  avail: Math.max(0, product.seat_total - product.seat_used),
                  total: product.seat_total,
                })}
              </span>
            </div>
            {product.seat_total <= BUSINESS_LIMITS.MAX_PRODUCT_SEATS && (
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                {Array.from({ length: product.seat_total }).map((_, idx) => {
                  const taken = idx < product.seat_used;
                  return (
                    <div
                      key={idx}
                      className="p-3 rounded-xl border text-center"
                      style={{
                        borderColor: taken ? 'var(--border-color)' : 'var(--success)',
                        backgroundColor: taken ? 'var(--bg-subtle)' : 'var(--success-soft)',
                      }}
                    >
                      <div className="font-mono-num text-xs font-semibold">
                        {fmt(sf.seatLabel, { index: idx + 1 })}
                      </div>
                      <div
                        className="text-[11px] mt-1 font-medium"
                        style={{ color: taken ? 'var(--ink-muted)' : 'var(--success)' }}
                      >
                        {taken ? sf.seatTaken : sf.seatAvailable}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* API 算力成本交互测算器（独立隔离状态防整页滑块重渲染） */}
        {product.delivery_type === 'api_key' && <ApiCostEstimator />}

        {/* 图文详情正文 */}
        {(product.summary_markdown || hasDetailMarkdown) && (
          <div className="mt-8 pt-6 border-t" style={{ borderColor: 'var(--border-color)' }}>
            {product.summary_markdown && (
              <p
                className="font-editorial text-lg leading-relaxed mb-5 pb-4 border-b"
                style={{ color: 'var(--ink-primary)', borderColor: 'var(--border-color)' }}
              >
                {product.summary_markdown}
              </p>
            )}
            {hasDetailMarkdown && (
              <Suspense fallback={<div className="h-16 rounded-xl animate-pulse bg-[var(--bg-subtle)]" />}>
                <LazyRichContentRenderer content={product.detail_markdown} />
              </Suspense>
            )}
          </div>
        )}
      </div>

      {/* 常见问题 */}
      {product.faq.length > 0 && (
        <div className="paper-card rounded-2xl p-6 sm:p-7">
          <div className="flex items-center gap-2 mb-4">
            <HelpCircle className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h2 className="font-editorial text-xl font-semibold">{sf.faqTitle}</h2>
          </div>
          <div className="divide-y" style={{ borderColor: 'var(--border-color)' }}>
            {product.faq.map((item, idx) => (
              <details key={idx} className="py-3.5 group" open={idx === 0}>
                <summary className="text-sm font-semibold cursor-pointer list-none flex items-center justify-between gap-2">
                  <span>{item.q}</span>
                  <span className="text-xs font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                    {sf.expandLabel}
                  </span>
                </summary>
                <p
                  className="text-xs sm:text-[13px] mt-2.5 leading-relaxed"
                  style={{ color: 'var(--ink-secondary)' }}
                >
                  {item.a}
                </p>
              </details>
            ))}
          </div>
        </div>
      )}
    </article>
  );
});

const instructions = {
  'zh-CN': [
    '如何领取与使用',
    '核对规格和收款方，付款后保留订单号和查单凭证。',
    '在查单页查看交付内容，例如授权码或下载入口。按商品说明使用，切勿公开凭证。',
    '在查单页跟踪处理进度。等待商家交付期间无需再次付款。',
    '领取前请核对退款条件。遇到问题可从原订单发起售后。',
  ],
  'zh-TW': [
    '領取與使用',
    '核對規格和收款方，付款後保留訂單號和查詢憑證。',
    '到查單頁查看交付內容，例如授權碼或下載入口。按商品說明使用，請勿公開憑證。',
    '在查單頁追蹤處理進度。等待商家交付時無須重複付款。',
    '領取前請核對退款條件。遇到問題可從原訂單申請售後。',
  ],
  en: [
    'How to receive and use your purchase',
    'Check the option and payee. Keep your order number and lookup details.',
    'Open your order to find the delivery, such as a license code or download link. Follow the product instructions and keep codes private.',
    'Track the order while the seller prepares delivery. Do not pay again.',
    'Review refund terms before claiming. Contact support from the original order if needed.',
  ],
  ja: [
    '受け取り・利用方法',
    '仕様と支払先を確認し、注文番号と照会情報を保存してください。',
    '注文照会からライセンスコードやダウンロード先などを確認します。説明に従い、コードは公開しないでください。',
    '注文画面で販売者の対応をお待ちください。再決済は不要です。',
    '受け取り前に返金条件を確認し、問題があれば注文からお問い合わせください。',
  ],
  ko: [
    '수령 및 사용 방법',
    '옵션과 수취인을 확인하고 주문 번호와 조회 정보를 보관하세요.',
    '주문 조회에서 라이선스 코드 또는 다운로드 링크 등을 확인하세요. 상품 안내에 따라 사용하고 코드를 공유하지 마세요.',
    '주문 조회에서 판매자의 처리 과정을 확인하세요. 다시 결제할 필요가 없습니다.',
    '수령 전 환불 조건을 확인하세요. 문제 발생 시 주문에서 지원을 요청하세요.',
  ],
};
