import { Lock, RotateCcw, Save } from 'lucide-react';
import type { AgentPricingProductRow } from '../../../api/agent.api';
import { fmt } from '../../../i18n';
import { useAgentPricingI18n } from '../../../i18n/namespaces/agent-pricing';

interface AgentPricingSkuTableProps {
  product: AgentPricingProductRow;
  selectedKeys: Set<string>;
  drafts: Record<string, string>;
  savingKey: string | null;
  onToggleSelectSpec: (key: string) => void;
  onDraftChange: (key: string, val: string) => void;
  onSaveSpec: (specId: string) => void;
  onResetSpec: (specId: string) => void;
}

export function AgentPricingSkuTable({
  product: p,
  selectedKeys,
  drafts,
  savingKey,
  onToggleSelectSpec,
  onDraftChange,
  onSaveSpec,
  onResetSpec,
}: AgentPricingSkuTableProps) {
  const ap = useAgentPricingI18n();

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs text-left border-collapse">
        <thead>
          <tr
            className="border-b text-[11px]"
            style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
          >
            <th className="py-2 pl-10 pr-2 w-10">{ap.prodColPick}</th>
            <th className="py-2 pr-3">{ap.prodColSku}</th>
            <th className="py-2 px-2.5 text-right whitespace-nowrap w-24">{ap.prodColGuidePrice}</th>
            <th className="py-2 px-2.5 text-right whitespace-nowrap w-24">
              <span className="inline-flex items-center justify-end gap-1">
                <Lock className="w-3 h-3" /> {ap.prodColCostFloor}
              </span>
            </th>
            <th className="py-2 px-2.5 text-right whitespace-nowrap w-28">{ap.prodColRetailPrice}</th>
            <th className="py-2 px-2.5 text-right whitespace-nowrap w-28">{ap.prodColUnitProfit}</th>
            <th className="py-2 pl-2.5 pr-4 text-right whitespace-nowrap w-28">{ap.prodColActions}</th>
          </tr>
        </thead>
        <tbody>
          {p.specs.map((s) => {
            const key = `${p.product_id}:${s.spec_id}`;
            const currentVal = Number(drafts[key] ?? s.effective_sell_price);
            const liveProfit = Number.isNaN(currentVal) ? 0 : Number((currentVal - s.cost_price).toFixed(2));
            const marginPct =
              s.cost_price > 0 && liveProfit > 0 ? Math.round((liveProfit / s.cost_price) * 100) : 0;
            const isBelowCost = !Number.isNaN(currentVal) && currentVal < s.cost_price;
            const isDirty = Math.abs(currentVal - s.effective_sell_price) > 0.001;
            const checked = selectedKeys.has(key);

            return (
              <tr
                key={key}
                className="border-b last:border-b-0 transition-colors"
                style={{
                  borderColor: 'var(--border-color)',
                  backgroundColor: checked
                    ? 'color-mix(in srgb, var(--accent-soft) 50%, transparent)'
                    : isDirty
                      ? 'color-mix(in srgb, var(--warning-soft) 35%, transparent)'
                      : 'transparent',
                }}
              >
                <td className="py-2.5 pl-10 pr-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleSelectSpec(key)}
                    aria-label={fmt(ap.prodPickSkuAria, { prodTitle: p.title, specName: s.spec_name })}
                  />
                </td>
                <td className="py-2.5 pr-3">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {s.spec_name}
                    </span>
                    {s.custom_price !== null && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                        style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        {ap.prodCustomPriceTag}
                      </span>
                    )}
                    {isDirty && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                        style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                      >
                        {ap.prodPendingSaveTag}
                      </span>
                    )}
                  </div>
                </td>
                <td
                  className="py-2.5 px-2.5 text-right font-mono-num whitespace-nowrap"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  ¥{s.main_price.toFixed(2)}
                </td>
                <td className="py-2.5 px-2.5 text-right font-mono-num font-semibold whitespace-nowrap">
                  ¥{s.cost_price.toFixed(2)}
                </td>
                <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                  <input
                    type="number"
                    step="0.1"
                    min={s.cost_price}
                    aria-label={`${p.title} ${s.spec_name} ${ap.prodColRetailPrice}`}
                    value={drafts[key] ?? ''}
                    onChange={(e) => onDraftChange(key, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isBelowCost) {
                        e.preventDefault();
                        onSaveSpec(s.spec_id);
                      }
                    }}
                    className="acct-input py-1 px-2 w-24 text-right font-mono-num text-xs inline-block"
                    style={{
                      borderColor: isBelowCost ? 'var(--danger)' : isDirty ? 'var(--accent)' : undefined,
                    }}
                  />
                </td>
                <td
                  className="py-2.5 px-2.5 text-right font-mono-num font-semibold whitespace-nowrap"
                  style={{ color: isBelowCost ? 'var(--danger)' : 'var(--success)' }}
                >
                  {isBelowCost ? (
                    ap.prodBelowCost
                  ) : (
                    <span>
                      +¥{liveProfit.toFixed(2)}
                      <span className="text-[10.5px] font-normal ml-1 opacity-75">(+{marginPct}%)</span>
                    </span>
                  )}
                </td>
                <td className="py-2.5 pl-2.5 pr-4 text-right whitespace-nowrap">
                  <div className="inline-flex items-center justify-end gap-1">
                    <button
                      type="button"
                      disabled={savingKey === key || isBelowCost}
                      onClick={() => onSaveSpec(s.spec_id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-40"
                      style={{
                        backgroundColor: isDirty ? 'var(--accent)' : 'var(--accent-soft)',
                        color: isDirty ? '#FAF9F5' : 'var(--accent)',
                      }}
                    >
                      <Save className="w-3 h-3" />
                      {ap.prodSaveSingleBtn}
                    </button>
                    {s.custom_price !== null && (
                      <button
                        type="button"
                        disabled={savingKey === key}
                        onClick={() => onResetSpec(s.spec_id)}
                        className="inline-flex items-center justify-center p-1.5 rounded-lg border cursor-pointer"
                        style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
                        title={ap.prodResetSingleTitle}
                        aria-label={ap.prodResetSingleTitle}
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
