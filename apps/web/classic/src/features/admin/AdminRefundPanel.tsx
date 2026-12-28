import { ChevronDown, ChevronUp, Loader2, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatCny } from '../../../../../../packages/money';
import {
  adminRefundApi,
  type RefundCommand,
  type RefundMode,
  type RefundView,
} from '../../api/admin-refund.api';
import { openConfirm } from '../../components/ConfirmDialog';
import { PartialRefunds } from '../../components/PartialRefunds';
import { fmt, useI18n } from '../../i18n';
import { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import {
  useAdminRefundPolicyQuery,
  useRefundOrderMutation,
  useSaveRefundPolicyMutation,
} from '../../queries/admin-ops.queries';

export function AdminRefundPolicyButton({ title, subtitle }: { title?: string; subtitle?: string } = {}) {
  const ac = useAdminCoreI18n();
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<RefundMode>('manual');
  const [message, setMessage] = useState('');
  const policyQuery = useAdminRefundPolicyQuery(expanded);
  const savePolicyMutation = useSaveRefundPolicyMutation();
  const busy = policyQuery.isFetching || savePolicyMutation.isPending;

  useEffect(() => {
    if (policyQuery.data?.mode) setMode(policyQuery.data.mode);
  }, [policyQuery.data?.mode]);

  useEffect(() => {
    if (policyQuery.error) {
      setMessage(policyQuery.error instanceof Error ? policyQuery.error.message : ac.refPolicyLoadFailed);
    }
  }, [policyQuery.error, ac.refPolicyLoadFailed]);

  async function load() {
    setMessage('');
    setExpanded(true);
    await policyQuery.refetch();
  }

  return (
    <div className="mb-4 space-y-3">
      <div
        className="flex flex-wrap items-center justify-between gap-3 pb-3.5 border-b"
        style={{ borderColor: 'var(--border-color)' }}
      >
        {title && (
          <div>
            <h2 className="font-editorial text-xl font-semibold">{title}</h2>
            {subtitle && (
              <p className="text-xs mt-0.5" style={{ color: 'var(--ink-muted)' }}>
                {subtitle}
              </p>
            )}
          </div>
        )}
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-medium cursor-pointer transition-colors shrink-0 disabled:opacity-50"
          style={{
            borderColor: expanded ? 'var(--accent)' : 'var(--border-strong)',
            backgroundColor: expanded ? 'var(--accent-soft)' : 'var(--bg-canvas)',
            color: expanded ? 'var(--accent)' : 'var(--ink-primary)',
          }}
          disabled={busy}
          onClick={() => {
            if (expanded) setExpanded(false);
            else void load();
          }}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
          <span>{expanded ? ac.refPolicyHide : ac.refPolicyShow}</span>
          {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>
      {expanded && (
        <form
          className="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3"
          style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || !policyQuery.data) return;
            setMessage('');
            try {
              const saved = await savePolicyMutation.mutateAsync({ mode, version: policyQuery.data.version });
              setMode(saved.mode);
              setMessage(ac.refPolicySaved);
            } catch (error) {
              setMessage(error instanceof Error ? error.message : ac.refPolicySaveFailed);
            }
          }}
        >
          <fieldset disabled={busy || !policyQuery.data} className="space-y-1 text-xs">
            <legend>{ac.refPolicyMode}</legend>
            <div className="flex flex-wrap gap-3">
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="refund-mode"
                  checked={mode === 'manual'}
                  onChange={() => setMode('manual')}
                />
                {ac.refModeManual}
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="refund-mode"
                  checked={mode === 'automatic'}
                  onChange={() => setMode('automatic')}
                />
                {ac.refPolicyAutomatic}
              </label>
            </div>
          </fieldset>
          <button
            type="submit"
            disabled={busy || !policyQuery.data}
            className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {ac.refPolicySave}
          </button>
          <p className="w-full text-[11px]" style={{ color: 'var(--ink-muted)' }}>
            {ac.refPolicyHint}
          </p>
        </form>
      )}
      {message && (
        <p role="status" className="text-xs">
          {message}
        </p>
      )}
    </div>
  );
}

interface RefundPanelProps {
  orderNo: string;
  view: RefundView;
  onClose: () => void;
  onComplete?: () => Promise<void>;
}
const copy = {
  'zh-CN': [
    '退款原因',
    '先取消订单并退回余额和推广金，渠道款需另行确认原路退回。',
    '当前订单不支持直接退款，请核对订单和售后记录。',
    '提交原路退款',
    '推广金',
    '操作结果待核实，请重新打开退款面板查看。',
  ],
  'zh-TW': [
    '退款原因',
    '先取消訂單並退回餘額和推廣金，通路款項需另行確認原路退回。',
    '目前訂單無法直接退款，請核對訂單與售後紀錄。',
    '提交原路退款',
    '推廣金',
    '操作結果待確認，請重新開啟退款面板查看。',
  ],
  en: [
    'Refund reason',
    'Cancel this order and restore wallet and promotional credits. Confirm the provider refund separately.',
    'Direct refund unavailable. Review the order and support history.',
    'Refund original payment',
    'Promo credits',
    'Outcome unconfirmed. Reopen the refund panel to check.',
  ],
  ja: [
    '返金理由',
    '注文を取り消し、残高と紹介クレジットを戻します。決済元への返金は別途確認してください。',
    '直接返金できません。注文とサポート履歴をご確認ください。',
    '決済元へ返金',
    '紹介クレジット',
    '処理結果は未確認です。返金画面を開き直してください。',
  ],
  ko: [
    '환불 사유',
    '주문을 취소하고 잔액 및 추천 적립금을 복구합니다. 원 결제 수단 환불은 별도로 확인하세요.',
    '직접 환불할 수 없습니다. 주문 및 지원 기록을 확인하세요.',
    '원 결제 수단으로 환불',
    '추천 적립금',
    '처리 결과가 확인되지 않았습니다. 환불 화면을 다시 여세요.',
  ],
};
const amount = (value: string) => `¥${formatCny(BigInt(value))}`;
const evidenceText = {
  'zh-CN': ['与渠道已确认的退款一致。', '凭据不匹配或渠道尚未确认，账本未变更。'],
  'zh-TW': ['與通路確認的退款一致。', '憑據不符或通路尚未確認，帳本未變更。'],
  en: ['Matches the confirmed provider refund.', 'No confirmed match. The ledger is unchanged.'],
  ja: ['決済元の返金記録と一致しました。', '一致する確認済み記録はありません。台帳は変更されていません。'],
  ko: ['결제사 환불 내역과 일치합니다.', '확인된 일치 내역이 없습니다. 원장은 변경되지 않았습니다.'],
};
export function AdminRefundPanel({ orderNo, view, onClose, onComplete }: RefundPanelProps) {
  const ac = useAdminCoreI18n();
  const { locale } = useI18n();
  const words = copy[locale];
  const mutation = useRefundOrderMutation();
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [confirming, setConfirming] = useState(false);
  const busy = confirming || mutation.isPending;
  const info = mutation.data ?? view;
  const state = info.returnState;
  const closed = ['refunded', 'revoked'].includes(info.state);
  const paid = closed && (!info.provider || state === 'wallet' || state === 'succeeded' || state === 'paid');
  const start = closed && state === 'waiting';
  const query = closed && ['pending', 'unknown', 'channel'].includes(state ?? '');
  const cancel = info.state === 'reserved' && info.refundable;
  const action: RefundCommand['action'] = query ? 'query' : start ? 'start' : 'request';
  const label = query
    ? info.provider === 'usdt'
      ? ac.audRefreshBtn
      : ac.refQueryGateway
    : start
      ? words[3]
      : ac.refRequest;
  const title = fmt(ac.refOrderTitle, { orderNo });
  const status = paid
    ? ac.refStatusSucceeded
    : state === 'failed'
      ? ac.refStatusFailed
      : state === 'unknown'
        ? ac.refStatusUnknown
        : query
          ? ac.refStatusPending
          : start
            ? ac.refStatusManual
            : cancel
              ? ac.refStatusReady
              : words[2];
  async function execute() {
    if (busy || (!query && !reason.trim())) return;
    setMessage('');
    setConfirming(true);
    try {
      if (
        !query &&
        !(await openConfirm({
          title: label,
          description: start ? `${info.provider} · ${amount(info.external)}` : words[1],
          detail: orderNo,
          confirmLabel: label,
          tone: 'danger',
        }))
      )
        return;
      const result = await mutation.mutateAsync({ orderNo, command: { action, reason: reason.trim() } });
      if (
        ['refunded', 'revoked'].includes(result.state) &&
        (!result.provider || ['paid', 'succeeded', 'wallet'].includes(result.returnState ?? ''))
      )
        await onComplete?.();
    } catch {
      setMessage(words[5]);
    } finally {
      setConfirming(false);
    }
  }
  return (
    <section className="my-4 space-y-3 rounded-xl border p-4 text-xs break-words" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        <button type="button" className="rounded-lg border px-3 py-1.5" disabled={busy} onClick={onClose}>
          {ac.refClose}
        </button>
      </div>
      {info.state !== 'claimed' && <p role="status">{status}</p>}
      <p className="font-mono-num">
        {ac.refRouteWallet} {amount(info.wallet)} · {words[4]} {amount(info.promo)}{' '}
        {info.provider && `· ${info.provider} ${amount(info.external)} · ${info.receipt}`}
      </p>
      {info.state === 'claimed' && <PartialRefunds id={orderNo} admin />}
      {(start || query || cancel) && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void execute();
          }}
        >
          {!query && (
            <label className="space-y-1 grow">
              <span className="block">{words[0]}</span>
              <input
                className="acct-input"
                required
                maxLength={240}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                disabled={busy}
              />
            </label>
          )}
          <button
            type="submit"
            disabled={busy || (!query && !reason.trim())}
            className="rounded-lg border px-3 py-2 disabled:opacity-50"
            style={{ color: 'var(--danger)' }}
          >
            {label}
          </button>
        </form>
      )}
      {closed && info.provider && state !== 'wallet' && (
        <form
          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const form = new FormData(e.currentTarget);
            setConfirming(true);
            setMessage('');
            try {
              const result = await adminRefundApi.checkProof(orderNo, form);
              setMessage(evidenceText[locale][result.matched ? 0 : 1]);
            } catch {
              setMessage(ac.refActionFailed);
            } finally {
              setConfirming(false);
            }
          }}
        >
          <label className="space-y-1">
            <span className="block">{ac.refProofOriginal}</span>
            <input className="acct-input" name="originalPayment" maxLength={256} required />
          </label>
          <label className="space-y-1">
            <span className="block">{ac.refAmount}</span>
            <input
              className="acct-input"
              name="amount"
              type="number"
              step={info.provider === 'usdt' ? '0.0001' : '0.01'}
              min={info.provider === 'usdt' ? '0.0001' : '0.01'}
              required
            />
          </label>
          <label className="space-y-1">
            <span className="block">{ac.refCurrency}</span>
            <input
              className="acct-input"
              name="currency"
              value={info.provider === 'usdt' ? 'USDT' : 'CNY'}
              readOnly
            />
          </label>
          <label className="space-y-1">
            <span className="block">{ac.refProofReference}</span>
            <input className="acct-input" name="reference" maxLength={256} required />
          </label>
          <button type="submit" disabled={busy} className="rounded-lg border px-3 py-1.5">
            {ac.refConfirm}
          </button>
        </form>
      )}
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
