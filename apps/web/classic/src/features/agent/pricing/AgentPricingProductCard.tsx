/**
 * 单个商品分组定价与多 SKU 利润试算卡片
 */

import { ChevronDown, ChevronRight, Eye, EyeOff, FileEdit, Layers, Loader2, Save } from 'lucide-react';
import { lazy, memo, Suspense } from 'react';

export const loadAgentPricingSkuTable = () =>
  import('./AgentPricingSkuTable').then((m) => ({ default: m.AgentPricingSkuTable }));
const LazyAgentPricingSkuTable = lazy(loadAgentPricingSkuTable);

import type { AgentPricingProductRow } from '../../../api/agent.api';
import { fmt } from '../../../i18n';
import { useAgentPricingI18n } from '../../../i18n/namespaces/agent-pricing';

interface AgentPricingProductCardProps {
  product: AgentPricingProductRow;
  isExpanded: boolean;
  selectedKeys: Set<string>;
  drafts: Record<string, string>;
  savingKey: string | null;
  savingProductId: number | null;
  togglingProductId: number | null;
  onToggleExpand: () => void;
  onToggleSelectProduct: () => void;
  onToggleSelectSpec: (key: string) => void;
  onDraftChange: (key: string, val: string) => void;
  onSaveSpec: (specId: string) => void;
  onResetSpec: (specId: string) => void;
  onSaveProductDirty: () => void;
  onOpenContentDrawer: () => void;
  onToggleListing: () => void;
}

function AgentPricingProductCardInner({
  product: p,
  isExpanded,
  selectedKeys,
  drafts,
  savingKey,
  savingProductId,
  togglingProductId,
  onToggleExpand,
  onToggleSelectProduct,
  onToggleSelectSpec,
  onDraftChange,
  onSaveSpec,
  onResetSpec,
  onSaveProductDirty,
  onOpenContentDrawer,
  onToggleListing,
}: AgentPricingProductCardProps) {
  const ap = useAgentPricingI18n();
  const isMultiSku = p.specs.length > 1;
  const specKeys = p.specs.map((s) => `${p.product_id}:${s.spec_id}`);
  const checkedCount = specKeys.filter((k) => selectedKeys.has(k)).length;
  const allProdChecked = specKeys.length > 0 && checkedCount === specKeys.length;

  const minCost = Math.min(...p.specs.map((s) => s.cost_price));
  const maxCost = Math.max(...p.specs.map((s) => s.cost_price));
  const minSell = Math.min(...p.specs.map((s) => s.effective_sell_price));
  const maxSell = Math.max(...p.specs.map((s) => s.effective_sell_price));

  const prodDirtyCount = p.specs.filter((s) => {
    const val = Number(drafts[`${p.product_id}:${s.spec_id}`]);
    return !Number.isNaN(val) && val >= s.cost_price && Math.abs(val - s.effective_sell_price) > 0.001;
  }).length;

  return (
    <div
      className="rounded-2xl border overflow-hidden transition-opacity"
      style={{
        borderColor: prodDirtyCount > 0 ? 'var(--accent)' : 'var(--border-color)',
        backgroundColor: 'var(--bg-surface)',
        opacity: p.is_listed ? 1 : 0.65,
      }}
    >
      <div
        className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderBottom: isExpanded ? '1px solid var(--border-color)' : 'none',
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0 basis-full sm:flex-1">
          <input
            type="checkbox"
            checked={allProdChecked}
            onChange={onToggleSelectProduct}
            aria-label={fmt(ap.prodSelectAllAria, { title: p.title })}
          />
          <button
            type="button"
            onMouseEnter={() => void loadAgentPricingSkuTable()}
            onFocus={() => void loadAgentPricingSkuTable()}
            onClick={onToggleExpand}
            className="flex items-center gap-2 min-w-0 text-left cursor-pointer flex-1"
          >
            {isExpanded ? (
              <ChevronDown className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            ) : (
              <ChevronRight className="w-4 h-4 shrink-0" style={{ color: 'var(--ink-muted)' }} />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span
                  className="text-xs sm:text-[13px] font-semibold truncate max-w-[340px]"
                  style={{ color: 'var(--ink-primary)' }}
                >
                  {p.title}
                </span>
                <span
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-mono-num font-medium"
                  style={{
                    backgroundColor: isMultiSku ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                    color: isMultiSku ? 'var(--accent)' : 'var(--ink-secondary)',
                  }}
                >
                  <Layers className="w-2.5 h-2.5" />
                  {fmt(ap.prodSkuCount, { count: p.specs.length })}
                </span>
                {!p.is_listed && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                    style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-muted)' }}
                  >
                    {ap.prodHiddenBadge}
                  </span>
                )}
                {p.has_content_override && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                    style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                  >
                    {ap.prodOverrideBadge}
                  </span>
                )}
                {checkedCount > 0 && checkedCount < specKeys.length && (
                  <span className="text-[10.5px] font-mono-num" style={{ color: 'var(--accent)' }}>
                    {fmt(ap.prodCheckedCount, { checked: checkedCount, total: specKeys.length })}
                  </span>
                )}
              </div>
              <div className="text-[11px] font-mono-num mt-0.5" style={{ color: 'var(--ink-muted)' }}>
                {ap.prodCostRangePrefix}
                {minCost === maxCost ? minCost.toFixed(2) : `${minCost.toFixed(2)}–${maxCost.toFixed(2)}`}
                {' · '}
                {ap.prodRetailPrefix}{' '}
                <strong style={{ color: 'var(--ink-primary)' }}>
                  ¥{minSell === maxSell ? minSell.toFixed(2) : `${minSell.toFixed(2)}–${maxSell.toFixed(2)}`}
                </strong>
              </div>
            </div>
          </button>
        </div>

        <div className="flex items-center gap-1.5 max-w-full flex-wrap">
          {prodDirtyCount > 0 && (
            <button
              type="button"
              disabled={savingProductId === p.product_id}
              onClick={onSaveProductDirty}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              {savingProductId === p.product_id ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Save className="w-3 h-3" />
              )}
              {fmt(ap.prodSaveBtn, { count: prodDirtyCount })}
            </button>
          )}
          <button
            type="button"
            onClick={onOpenContentDrawer}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer"
            style={{
              borderColor: 'var(--border-strong)',
              backgroundColor: 'var(--bg-surface)',
              color: 'var(--ink-primary)',
            }}
          >
            <FileEdit className="w-3 h-3" style={{ color: 'var(--accent)' }} />
            {ap.prodOverrideBtn}
          </button>
          <button
            type="button"
            disabled={togglingProductId === p.product_id}
            onClick={onToggleListing}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer"
            style={{
              borderColor: p.is_listed ? 'var(--border-color)' : 'var(--success)',
              backgroundColor: p.is_listed ? 'var(--bg-surface)' : 'var(--success-soft)',
              color: p.is_listed ? 'var(--ink-secondary)' : 'var(--success)',
            }}
          >
            {p.is_listed ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
            {p.is_listed ? ap.prodUnlistBtn : ap.prodRelistBtn}
          </button>
        </div>
      </div>

      {isExpanded && (
        <Suspense
          fallback={
            <div className="py-6 flex justify-center">
              <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          }
        >
          <LazyAgentPricingSkuTable
            product={p}
            selectedKeys={selectedKeys}
            drafts={drafts}
            savingKey={savingKey}
            onToggleSelectSpec={onToggleSelectSpec}
            onDraftChange={onDraftChange}
            onSaveSpec={onSaveSpec}
            onResetSpec={onResetSpec}
          />
        </Suspense>
      )}
    </div>
  );
}

export const AgentPricingProductCard = memo(AgentPricingProductCardInner, (prev, next) => {
  if (prev.product !== next.product || prev.isExpanded !== next.isExpanded) return false;
  const pid = next.product.product_id;
  if ((prev.savingProductId === pid) !== (next.savingProductId === pid)) return false;
  if ((prev.togglingProductId === pid) !== (next.togglingProductId === pid)) return false;
  const prefix = `${pid}:`;
  const prevSavingMine = prev.savingKey?.startsWith(prefix) ? prev.savingKey : null;
  const nextSavingMine = next.savingKey?.startsWith(prefix) ? next.savingKey : null;
  if (prevSavingMine !== nextSavingMine) return false;
  for (const s of next.product.specs) {
    const key = `${pid}:${s.spec_id}`;
    if (prev.drafts[key] !== next.drafts[key]) return false;
    if (prev.selectedKeys.has(key) !== next.selectedKeys.has(key)) return false;
  }
  return true;
});
