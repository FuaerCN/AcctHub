import { memo } from 'react';
import { resolveLocalizedField } from '../../../shared/domain/i18n';
import { formatYuanPrice } from '../../../shared/domain/money';
import { useI18n } from '../../i18n';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { useDisplayCurrency } from '../../lib/currency';
import type { Product } from '../../types';

interface ProductSpecSelectorProps {
  specs: Product['specs'];
  stockMode: Product['stock_mode'];
  deliveryType: Product['delivery_type'];
  specStock: Product['spec_stock'];
  activeSpecId: string | undefined;
  onSelectSpec: (specId: string) => void;
}

export const ProductSpecSelector = memo(function ProductSpecSelector({
  specs,
  stockMode,
  deliveryType,
  specStock,
  activeSpecId,
  onSelectSpec,
}: ProductSpecSelectorProps) {
  const { locale } = useI18n();
  const sf = useStorefrontI18n();
  const { currency, formatMoney } = useDisplayCurrency();
  const fmtPrice = (cny: number) => (currency === 'CNY' ? formatYuanPrice(cny) : formatMoney(cny));

  if (specs.length === 0) return null;

  return (
    <fieldset className="border-0 p-0 m-0 min-w-0" aria-label={sf.selectSpecTitle}>
      <div className="text-xs font-semibold mb-2">{sf.selectSpecTitle}</div>
      <div className="space-y-2">
        {specs.map((spec, idx) => {
          const selected = spec.id === activeSpecId;
          const specCards =
            stockMode === 'cards' && deliveryType !== 'api_key'
              ? (specStock?.[spec.id] ?? (specs.length <= 1 ? (specStock?.default ?? 0) : 0))
              : undefined;
          const soldOut = typeof specCards === 'number' && specCards <= 0;
          return (
            <button
              key={spec.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onSelectSpec(spec.id)}
              onKeyDown={(e) => {
                if (
                  !['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(e.key) ||
                  specs.length <= 1
                ) {
                  return;
                }
                e.preventDefault();
                const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
                const nextIdx = (idx + delta + specs.length) % specs.length;
                onSelectSpec(specs[nextIdx].id);
                const buttons = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button');
                buttons?.[nextIdx]?.focus();
              }}
              className="w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer touch-manipulation"
              style={{
                borderColor: selected ? 'var(--accent)' : 'var(--border-color)',
                backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                opacity: soldOut ? 0.6 : 1,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold">
                  {resolveLocalizedField({
                    locale,
                    baseZh: spec.name,
                    legacyEn: spec.name_en,
                    field: 'title',
                  })}
                </span>
                <span className="font-mono-num text-sm font-semibold shrink-0">{fmtPrice(spec.price)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 mt-1">
                <span className="text-[11px]" style={{ color: 'var(--ink-secondary)' }}>
                  {spec.description || spec.badge || sf.instantDelivery}
                </span>
                {typeof specCards === 'number' && (
                  <span
                    className="text-[10.5px] font-mono-num font-medium"
                    style={{ color: soldOut ? 'var(--danger)' : 'var(--success)' }}
                  >
                    {soldOut ? sf.soldOutLabel : `${sf.inStockPrefix} ${specCards}`}
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
});
