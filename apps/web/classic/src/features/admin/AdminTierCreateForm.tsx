/**
 * 代理等级折扣防亏评估纯函数与新增代理等级表单
 */

import { Plus } from 'lucide-react';
import { type Dispatch, type SetStateAction, useState } from 'react';
import { discountDisplay } from '../../../shared/domain/money';
import { openConfirm } from '../../components/ConfirmDialog';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import {
  useCreateAdminAgentTierMutation,
  usePreviewNewAdminAgentTierLossMutation,
} from '../../queries/admin.queries';
import { createDiscountLossEvaluator, type DiscountLossRow, type NewTierDraft } from './tier-loss';

export { createDiscountLossEvaluator, type DiscountLossRow, type NewTierDraft };

interface AdminTierCreateFormProps {
  newTier: NewTierDraft;
  setNewTier: Dispatch<SetStateAction<NewTierDraft>>;
  showToast: (msg: string) => void;
}

export function AdminTierCreateForm({ newTier, setNewTier, showToast }: AdminTierCreateFormProps) {
  const aa = useAdminAgentsI18n();
  const previewNewLossMutation = usePreviewNewAdminAgentTierLossMutation();
  const createTierMutation = useCreateAdminAgentTierMutation();
  const submitting = previewNewLossMutation.isPending || createTierMutation.isPending;
  const [feeInput, setFeeInput] = useState<string | null>(null);
  const [discountInput, setDiscountInput] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (submitting) return;
        const effectiveFee = feeInput !== null ? Number(feeInput) : newTier.min_recharge;
        const effectiveDiscount = discountInput !== null ? Number(discountInput) : newTier.discount_rate;
        if (
          !Number.isFinite(effectiveFee) ||
          effectiveFee < 0 ||
          !Number.isFinite(effectiveDiscount) ||
          effectiveDiscount < 0.1
        ) {
          showToast(aa.tierCreateFailErr);
          return;
        }
        try {
          const discount = discountDisplay(effectiveDiscount);
          const risk = await previewNewLossMutation.mutateAsync({
            code: newTier.code,
            discountRate: effectiveDiscount,
          });
          if (risk.loss_confirmation) {
            const top = risk.loss_items[0];
            const safe = discountDisplay(risk.safe_min_discount);
            const ok = await openConfirm({
              title: aa.tierNewLossTitle,
              description: fmt(aa.tierNewLossDesc, {
                name: newTier.name,
                ...discount,
                count: risk.loss_items.length,
                safeRate: risk.safe_min_discount,
                safePct: safe.ratePct,
                safeFold: safe.zhFold,
              }),
              detail: fmt(aa.tierRowLossDetail, {
                title: top.product_title,
                specName: top.spec_name,
                sell: top.sell_price,
                agentPrice: top.min_agent_price,
                cost: top.cost_price,
                loss: top.loss_amount,
              }),
              confirmLabel: aa.tierNewLossConfirm,
              cancelLabel: aa.tierNewLossCancel,
              tone: 'danger',
            });
            if (!ok) return;
          }
          await createTierMutation.mutateAsync({
            ...newTier,
            min_recharge: effectiveFee,
            discount_rate: effectiveDiscount,
            commission_rate: 0,
            sub_override_rate: 0,
            loss_confirmation: risk.loss_confirmation ?? undefined,
            perks: [
              fmt(aa.tierPerkRate, discount),
              fmt(aa.tierPerkFee, { fee: effectiveFee }),
              aa.tierPerkDownline,
            ],
          });
          setFeeInput(null);
          setDiscountInput(null);
          setNewTier((n) => ({ ...n, code: '', name: '', level_rank: n.level_rank + 1 }));
          showToast(aa.tierCreatedToast);
        } catch (err) {
          showToast(err instanceof Error ? err.message : aa.tierCreateFailErr);
        }
      }}
      className="pt-4 border-t grid grid-cols-2 md:grid-cols-5 gap-2 items-center"
      style={{ borderColor: 'var(--border-color)' }}
    >
      <input
        aria-label={aa.tierNamePlaceholder}
        required
        placeholder={aa.tierNamePlaceholder}
        value={newTier.name}
        onChange={(e) => setNewTier({ ...newTier, name: e.target.value })}
        className="acct-input py-1.5 text-xs"
      />
      <input
        aria-label={aa.tierCodePlaceholder}
        required
        placeholder={aa.tierCodePlaceholder}
        value={newTier.code}
        onChange={(e) => setNewTier({ ...newTier, code: e.target.value })}
        className="acct-input py-1.5 text-xs font-mono-num"
      />
      <input
        aria-label={aa.tierFeePlaceholder}
        type="number"
        min={0}
        placeholder={aa.tierFeePlaceholder}
        value={feeInput ?? String(newTier.min_recharge)}
        onChange={(e) => {
          const val = e.target.value;
          setFeeInput(val);
          const parsed = Number(val);
          if (val.trim() !== '' && Number.isFinite(parsed)) {
            setNewTier({ ...newTier, min_recharge: parsed });
          }
        }}
        onBlur={() => {
          if (feeInput === null) return;
          const parsed = Number(feeInput);
          const normalized = feeInput.trim() !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
          setNewTier({ ...newTier, min_recharge: normalized });
          setFeeInput(null);
        }}
        className="acct-input py-1.5 text-xs font-mono-num"
      />
      <input
        aria-label={aa.tierDiscountPlaceholder}
        type="number"
        step="0.01"
        min={0.1}
        max={1}
        placeholder={aa.tierDiscountPlaceholder}
        value={discountInput ?? String(newTier.discount_rate)}
        onChange={(e) => {
          const val = e.target.value;
          setDiscountInput(val);
          const parsed = Number(val);
          if (val.trim() !== '' && Number.isFinite(parsed)) {
            setNewTier({ ...newTier, discount_rate: parsed });
          }
        }}
        onBlur={() => {
          if (discountInput === null) return;
          const parsed = Number(discountInput);
          const normalized =
            discountInput.trim() !== '' && Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 1
              ? parsed
              : 0.68;
          setNewTier({ ...newTier, discount_rate: normalized });
          setDiscountInput(null);
        }}
        className="acct-input py-1.5 text-xs font-mono-num"
      />
      <button
        type="submit"
        disabled={submitting}
        className="h-9 px-3 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1 disabled:opacity-50"
        style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
      >
        <Plus className="w-3.5 h-3.5" />
        {aa.tierCreateBtn}
      </button>
    </form>
  );
}
