/**
 * 代理开通 / 补差升级收银弹窗（首次开通在支付前自选店铺名与二级域名前缀并实时查重，付款后锁定）
 */

import { CreditCard, Loader2, ShieldCheck, Wallet, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ASYNC_PAYMENT_PROVIDERS } from '../../../shared/constants/enums';
import { discountDisplay } from '../../../shared/domain/money';
import { fmt } from '../../i18n';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../../lib/uiHelpers';
import type { AgentTierInfo, PaymentMethod } from '../../types';

export interface TierPayConfirmPayload {
  paymentMethod: string;
  desiredSlug?: string;
  desiredBrandName?: string;
}

interface AgentTierPayModalProps {
  open: boolean;
  tier: AgentTierInfo | null;
  isUpgrade: boolean;
  amountDue: number;
  userBalance: number;
  neutralBaseDomain?: string;
  paymentMethods: PaymentMethod[];
  submitting: boolean;
  onClose: () => void;
  onConfirmPay: (payload: TierPayConfirmPayload) => void;
}

type SlugStatus = {
  state: 'idle' | 'checking' | 'available' | 'conflict';
  checkedSlug: string;
  reason: string;
  suggestions: string[];
};

export function isAgentTierSlugReady(
  isUpgrade: boolean,
  desiredSlug: string,
  slugCheck: Pick<SlugStatus, 'state' | 'checkedSlug'>
): boolean {
  if (isUpgrade) return true;
  const cleaned = desiredSlug.trim().toLowerCase();
  return Boolean(cleaned) && slugCheck.state === 'available' && slugCheck.checkedSlug === cleaned;
}

const VALID_CANDIDATE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/;

export function validateCandidateAgentSlug(
  rawSlug: string,
  messages: { minErr: string; formatErr: string }
): { state: 'empty' } | { state: 'invalid'; reason: string } | { state: 'valid'; slug: string } {
  const cleaned = rawSlug.trim().toLowerCase();
  if (!cleaned) return { state: 'empty' };
  if (cleaned.length < 3) return { state: 'invalid', reason: messages.minErr };
  if (!VALID_CANDIDATE_SLUG_RE.test(cleaned) || cleaned.includes('--')) {
    return { state: 'invalid', reason: messages.formatErr };
  }
  return { state: 'valid', slug: cleaned };
}

export function AgentTierPayModal({
  open,
  tier,
  isUpgrade,
  amountDue,
  userBalance,
  paymentMethods,
  submitting,
  onClose,
  onConfirmPay,
}: AgentTierPayModalProps) {
  const ag = useAgentI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const [desiredBrand, setDesiredBrand] = useState('');
  const [desiredSlug, setDesiredSlug] = useState('');

  const options = useMemo(() => {
    const asyncList = paymentMethods.filter(
      (m) => m.enabled && (ASYNC_PAYMENT_PROVIDERS as readonly string[]).includes(m.id)
    );
    const hasBalance = paymentMethods.some((m) => m.id === 'balance' && m.enabled);
    return [
      ...asyncList.map((m) => ({
        id: m.id,
        name: m.name,
        desc: m.description,
        isBalance: false,
      })),
      ...(hasBalance
        ? [
            {
              id: 'balance',
              name: ag.payModalBalanceName,
              desc: fmt(ag.payModalBalanceHint, { balance: userBalance.toFixed(2) }),
              isBalance: true,
            },
          ]
        : []),
    ];
  }, [ag.payModalBalanceHint, ag.payModalBalanceName, paymentMethods, userBalance]);

  const [selected, setSelected] = useState('');
  const tierId = tier?.id ?? null;

  useEffect(() => {
    if (!open || tierId === null) {
      setDesiredBrand('');
      setDesiredSlug('');
      return;
    }
    setDesiredBrand('');
    setDesiredSlug('');
  }, [open, tierId]);

  useEffect(() => {
    if (!open) return;
    setSelected((prev) => {
      if (prev && options.some((o) => o.id === prev)) return prev;
      const firstOnline = options.find((o) => !o.isBalance);
      if (firstOnline) return firstOnline.id;
      return options[0]?.id || '';
    });
  }, [open, options]);

  const mountedRef = useRef(true);
  const closeSeqRef = useRef(0);
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const closingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      closeSeqRef.current += 1;
      closingRef.current = false;
    };
  }, []);

  useEffect(() => {
    closeSeqRef.current += 1;
    closingRef.current = false;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) openDialogModal(dialog);
    else if (!open && dialog.open) void closeDialogSmoothly(dialog);
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return attachDialogLightDismissFallback(dialog, onClose, () => !submittingRef.current);
  }, [onClose]);

  const handleClose = () => {
    if (submittingRef.current || closingRef.current) return;
    closingRef.current = true;
    const closeSeq = ++closeSeqRef.current;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (mountedRef.current && closeSeqRef.current === closeSeq) {
          onClose();
        }
      })
      .finally(() => {
        if (closeSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  };

  const selectedOption = options.find((o) => o.id === selected);
  const balanceInsufficient = Boolean(selectedOption?.isBalance && userBalance < amountDue);
  const slugReady = true;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: submitting ? 'none' : 'any' } as Record<string, string>)}
      aria-labelledby="agent-tier-pay-title"
      className="acct-dialog"
    >
      {tier && (
        <div className="p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div
                className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {ag.payModalStepBadge}
              </div>
              <h2 id="agent-tier-pay-title" className="font-editorial text-xl font-semibold">
                {isUpgrade
                  ? fmt(ag.upgradeConfirmTitle, { name: tier.name })
                  : fmt(ag.openConfirmTitle, { name: tier.name })}
              </h2>
            </div>
            <button
              type="button"
              onClick={handleClose}
              disabled={submitting}
              className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
              style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
              aria-label={ag.payModalCancelBtn}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div
            className="p-3.5 rounded-xl border space-y-1.5"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div className="flex items-center justify-between text-xs">
              <span style={{ color: 'var(--ink-muted)' }}>{ag.payModalDueLabel}</span>
              <span className="font-mono-num text-xl font-bold" style={{ color: 'var(--accent)' }}>
                ¥{amountDue.toFixed(2)}
              </span>
            </div>
            <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
              {fmt(ag.tierConfirmDesc, {
                diff: amountDue.toFixed(2),
                ...discountDisplay(tier.discount_rate),
              })}
            </p>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold">{ag.payModalMethodLabel}</div>
            {options.length === 0 ? (
              <div
                className="p-3 rounded-xl text-xs"
                style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                {ag.payModalNoChannelErr}
              </div>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
                {options.map((opt) => {
                  const active = selected === opt.id;
                  const lowBal = opt.isBalance && userBalance < amountDue;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={submitting}
                      onClick={() => setSelected(opt.id)}
                      className="w-full p-2.5 rounded-xl border text-left flex items-center justify-between gap-3 cursor-pointer transition-colors disabled:opacity-60"
                      style={{
                        borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                      }}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            color: active ? 'var(--accent)' : 'var(--ink-secondary)',
                          }}
                        >
                          {opt.isBalance ? (
                            <Wallet className="w-3.5 h-3.5" />
                          ) : (
                            <CreditCard className="w-3.5 h-3.5" />
                          )}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold truncate">{opt.name}</div>
                          <div
                            className="text-[11px] truncate"
                            style={{ color: lowBal ? 'var(--danger)' : 'var(--ink-muted)' }}
                          >
                            {lowBal ? ag.payModalBalanceInsufficient : opt.desc}
                          </div>
                        </div>
                      </div>
                      <span
                        className="w-4 h-4 rounded-full border-2 shrink-0"
                        style={{
                          borderColor: active ? 'var(--accent)' : 'var(--border-strong)',
                          backgroundColor: active ? 'var(--accent)' : 'transparent',
                        }}
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleClose}
              disabled={submitting}
              className="px-4 py-2 rounded-xl border text-xs font-medium cursor-pointer"
              style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
            >
              {ag.payModalCancelBtn}
            </button>
            <button
              type="button"
              disabled={submitting || !selected || balanceInsufficient || !slugReady}
              onClick={() =>
                onConfirmPay({
                  paymentMethod: selected,
                  desiredSlug: isUpgrade ? undefined : desiredSlug.trim().toLowerCase(),
                  desiredBrandName: isUpgrade ? undefined : desiredBrand.trim() || undefined,
                })
              }
              className="px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {selectedOption?.isBalance
                ? fmt(ag.payModalBalanceSubmitBtn, { diff: amountDue.toFixed(2) })
                : fmt(ag.payModalOnlineSubmitBtn, { diff: amountDue.toFixed(2) })}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
