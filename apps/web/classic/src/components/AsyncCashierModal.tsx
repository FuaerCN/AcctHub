import { useMutation } from '@tanstack/react-query';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { chainProof } from '../api/recharge.api';
import { fmt, useI18n } from '../i18n';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import { toast } from '../lib/toast';
import {
  attachDialogLightDismissFallback,
  closeDialogSmoothly,
  isSafeNavigateUrl,
  openDialogModal,
} from '../lib/uiHelpers';
import { useCheckPaymentIntentMutation, useSimulateSandboxPayMutation } from '../queries/orders.queries';
import {
  hasTerminalOrderFailure,
  isOrderAwaitingDelivery,
  isWalletRechargeAwaitingCredit,
  usePaymentIntentQuery,
} from '../queries/payment.queries';
import type { OrderRecord, PaymentIntentInfo } from '../types';

interface AsyncCashierModalProps {
  intent: PaymentIntentInfo | null;
  onClose: () => void;
  onTerminalClose?: () => void;
  onPaid: (result: { order?: OrderRecord | null; balance?: number }) => void;
}

/** 判断当前异步支付单是否已进入不可继续支付/不可恢复的终态（过期或订单终态失败），关闭弹窗时可安全释放幂等凭据 */
export function shouldRetireCheckoutProofOnCashierClose(
  liveIntent: PaymentIntentInfo | null,
  order?: OrderRecord | null
): boolean {
  if (!liveIntent) return false;
  if (liveIntent.status === 'expired') return true;
  if (liveIntent.biz_type !== 'order') return false;
  return hasTerminalOrderFailure(order) || isCashierDeliveryFailed(liveIntent, order);
}

/** 判断已付款支付单是否处于履约/入账失败态（覆盖商品订单、钱包充值与代理升级，统一供 UI 失败提示与回调拦截使用） */
export function isCashierDeliveryFailed(
  liveIntent: PaymentIntentInfo | null,
  order?: OrderRecord | null
): boolean {
  return Boolean(
    liveIntent &&
      liveIntent.status === 'paid' &&
      (liveIntent.fulfill_status === 'failed' ||
        (liveIntent.biz_type === 'order' && hasTerminalOrderFailure(order)))
  );
}

/** 判断异步收银台是否已完成交付/入账并可向宿主派发成功回调（订单处于风控挂单、凭据锁定或履约失败时留在弹窗展示提示） */
export function shouldNotifyCashierPaid(
  liveIntent: PaymentIntentInfo | null,
  result: { locked?: boolean; order?: OrderRecord | null; balance?: number } | null | undefined,
  alreadyNotifiedIntentNo: string | null
): boolean {
  if (!result || result.locked || result.order?.locked || !liveIntent || liveIntent.status !== 'paid') {
    return false;
  }
  if (alreadyNotifiedIntentNo === liveIntent.intent_no) return false;
  if (isWalletRechargeAwaitingCredit(liveIntent)) return false;
  if (isOrderAwaitingDelivery(liveIntent, result.order)) return false;
  if (isCashierDeliveryFailed(liveIntent, result.order)) {
    return false;
  }
  return true;
}

/** 校验轮询结果是否与当前弹窗挂载的支付单号一致，防止快速切换支付单时发生跨单数据串扰 */
export function resolveMatchedCashierQueryData<
  T extends { intent?: PaymentIntentInfo; order?: OrderRecord | null; locked?: boolean; balance?: number },
>(intent: PaymentIntentInfo | null, data: T | null | undefined): T | null {
  if (!intent || !data) return null;
  if (data.intent && data.intent.intent_no !== intent.intent_no) return null;
  return data;
}

/**
 * 统一异步支付收银台弹窗（支持 易支付 / Stripe / USDT TRC20 扫码、跳转、自动轮询与沙盒联调模拟）
 */
export function AsyncCashierModal({ intent, onClose, onTerminalClose, onPaid }: AsyncCashierModalProps) {
  const m = useCommonModalsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const actionBusyRef = useRef(false);
  const actionSeqRef = useRef(0);
  const closingRef = useRef(false);
  const query = usePaymentIntentQuery(intent);
  const checkPaymentMutation = useCheckPaymentIntentMutation();
  const simulateSandboxMutation = useSimulateSandboxPayMutation();
  const matchedQueryData = resolveMatchedCashierQueryData(intent, query.data);
  const { locale } = useI18n();
  const words = {
    'zh-CN': ['提交交易哈希', '核验中，请勿重复支付', '代币合约', '确认数'],
    'zh-TW': ['提交交易雜湊', '核驗中，請勿重複付款', '代幣合約', '確認數'],
    en: ['Submit transaction hash', 'Under review. Do not pay again.', 'Token contract', 'Confirmations'],
    ja: ['取引ハッシュを送信', '確認中です。重複して支払わないでください。', 'トークン契約', '承認数'],
    ko: ['거래 해시 제출', '확인 중입니다. 중복 결제하지 마세요.', '토큰 계약', '확인 수'],
  }[locale];
  const proof = useMutation({
    mutationFn: ({ id, hash }: { id: string; hash: string }) => chainProof(id, hash),
    onSuccess: () => {
      void query.refetch();
    },
  });
  const status = matchedQueryData?.intent;
  const liveIntent =
    intent && status
      ? {
          ...intent,
          chainState: status.chainState ?? intent.chainState,
          status: status.status,
          fulfill_status: status.fulfill_status,
          paid_at: status.paid_at,
        }
      : intent;
  const notifiedIntent = useRef<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<'check' | 'simulate' | null>(null);
  const checkResetRef = useRef(checkPaymentMutation.reset);
  checkResetRef.current = checkPaymentMutation.reset;
  const simulateResetRef = useRef(simulateSandboxMutation.reset);
  simulateResetRef.current = simulateSandboxMutation.reset;
  const checking = checkPaymentMutation.isPending || activeAction === 'check';
  const simulating = simulateSandboxMutation.isPending || activeAction === 'simulate';
  const actionBusy = checking || simulating;
  const shouldRetireRef = useRef(false);
  shouldRetireRef.current = shouldRetireCheckoutProofOnCashierClose(liveIntent, matchedQueryData?.order);

  useEffect(() => {
    return () => {
      actionSeqRef.current += 1;
      actionBusyRef.current = false;
      closingRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (liveIntent && !dialog.open) {
      openDialogModal(dialog);
    } else if (!liveIntent && dialog.open) {
      void closeDialogSmoothly(dialog);
    }
  }, [liveIntent]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return attachDialogLightDismissFallback(dialog, () => {
      if (shouldRetireRef.current) onTerminalClose?.();
      onClose();
    });
  }, [onClose, onTerminalClose]);

  const qrSource = liveIntent ? liveIntent.qr_content || liveIntent.pay_url : '';
  const intentNo = intent?.intent_no ?? null;
  const latestIntentNoRef = useRef<string | null>(intentNo);
  latestIntentNoRef.current = intentNo;

  useEffect(() => {
    void intentNo;
    actionSeqRef.current += 1;
    actionBusyRef.current = false;
    closingRef.current = false;
    setActiveAction(null);
    checkResetRef.current();
    simulateResetRef.current();
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (!intentNo) {
      notifiedIntent.current = null;
    }
    setCopiedField(null);
  }, [intentNo]);

  useEffect(() => {
    setQrDataUrl('');
    if (!qrSource) {
      return;
    }
    let active = true;
    void import('qrcode')
      .then((m) => m.default.toDataURL(qrSource, { width: 220, margin: 1 }))
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [qrSource]);

  useEffect(() => {
    const result = matchedQueryData;
    if (!shouldNotifyCashierPaid(liveIntent, result, notifiedIntent.current) || !liveIntent || !result) {
      return;
    }
    notifiedIntent.current = liveIntent.intent_no;
    onPaid({ order: result.order, balance: result.balance });
  }, [liveIntent, matchedQueryData, onPaid]);

  const handleClose = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    actionSeqRef.current += 1;
    actionBusyRef.current = false;
    setActiveAction(null);
    checkResetRef.current();
    simulateResetRef.current();
    const closeIntentNo = latestIntentNoRef.current;
    const closeSeq = actionSeqRef.current;
    const retireOnClose = shouldRetireRef.current;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (latestIntentNoRef.current !== closeIntentNo || actionSeqRef.current !== closeSeq) return;
        if (retireOnClose) onTerminalClose?.();
        onClose();
      })
      .finally(() => {
        if (actionSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  };

  if (!liveIntent) {
    return (
      <dialog
        ref={dialogRef}
        {...({ closedby: 'any' } as Record<string, string>)}
        aria-label={m.cshDialogAria}
        className="acct-dialog"
      />
    );
  }

  const awaitingCredit = isWalletRechargeAwaitingCredit(liveIntent);
  const awaitingDelivery = isOrderAwaitingDelivery(liveIntent, matchedQueryData?.order);
  const deliveryFailed = isCashierDeliveryFailed(liveIntent, matchedQueryData?.order);
  const isUsdt = liveIntent.provider.startsWith('usdt_');
  const usdtNetworkLabel =
    liveIntent.provider === 'usdt_bep20'
      ? 'BEP20 (BSC)'
      : liveIntent.provider === 'usdt_erc20'
        ? 'ERC20 (Ethereum)'
        : 'TRC20 (TRON)';
  const copyVal = async (key: string, val: string) => {
    const copyIntentNo = latestIntentNoRef.current;
    const copySeq = actionSeqRef.current;
    try {
      await navigator.clipboard.writeText(val);
      if (latestIntentNoRef.current !== copyIntentNo || actionSeqRef.current !== copySeq) return;
      setCopiedField(key);
      toast.success(m.cshCopied);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (latestIntentNoRef.current === copyIntentNo && actionSeqRef.current === copySeq) {
          setCopiedField(null);
        }
      }, 1600);
    } catch {
      if (latestIntentNoRef.current !== copyIntentNo || actionSeqRef.current !== copySeq) return;
      toast.error(m.authOpFailed, { alertRole: false });
    }
  };

  const handleManualCheck = async () => {
    if (actionBusyRef.current || closingRef.current) return;
    const targetIntentNo = liveIntent.intent_no;
    const reqSeq = ++actionSeqRef.current;
    actionBusyRef.current = true;
    setActiveAction('check');
    toast.clearErrors();
    try {
      await checkPaymentMutation.mutateAsync({
        intentNo: targetIntentNo,
        viewToken: intent?.view_token,
        receiptId: intent?.receiptId,
      });
      if (latestIntentNoRef.current !== targetIntentNo || actionSeqRef.current !== reqSeq) return;
      await query.refetch({ throwOnError: true });
    } catch (e) {
      if (latestIntentNoRef.current !== targetIntentNo || actionSeqRef.current !== reqSeq) return;
      toast.error(e instanceof Error ? e.message : m.cshCheckErr, { alertRole: false });
    } finally {
      if (actionSeqRef.current === reqSeq) {
        actionBusyRef.current = false;
        setActiveAction(null);
      }
    }
  };

  const handleSimulatePay = __ACCTHUB_SANDBOX__
    ? async () => {
        if (actionBusyRef.current || closingRef.current) return;
        const targetIntentNo = liveIntent.intent_no;
        const reqSeq = ++actionSeqRef.current;
        actionBusyRef.current = true;
        setActiveAction('simulate');
        toast.clearErrors();
        try {
          await simulateSandboxMutation.mutateAsync(targetIntentNo);
          if (latestIntentNoRef.current !== targetIntentNo || actionSeqRef.current !== reqSeq) return;
          await query.refetch({ throwOnError: true });
        } catch (e) {
          if (latestIntentNoRef.current !== targetIntentNo || actionSeqRef.current !== reqSeq) return;
          toast.error(e instanceof Error ? e.message : (m.cshSandboxErr ?? ''), { alertRole: false });
        } finally {
          if (actionSeqRef.current === reqSeq) {
            actionBusyRef.current = false;
            setActiveAction(null);
          }
        }
      }
    : undefined;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-label={m.cshDialogAria}
      className="acct-dialog"
    >
      <div className="p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <div
              className="text-[11px] font-mono-num uppercase tracking-wider"
              style={{ color: 'var(--accent)' }}
            >
              ASYNC CHECKOUT · {liveIntent.provider.toUpperCase()}
            </div>
            <h3 className="font-editorial text-xl font-semibold mt-0.5">
              {deliveryFailed
                ? m.cshTitleDeliveryFailed
                : awaitingDelivery
                  ? m.cshTitleAwaitingDelivery
                  : awaitingCredit
                    ? m.cshTitleAwaitingCredit
                    : liveIntent.status === 'paid'
                      ? m.cshTitlePaid
                      : liveIntent.status === 'expired'
                        ? m.cshTitleExpired
                        : m.cshTitlePending}
            </h3>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
            aria-label={m.cshCloseAria}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div
          className="rounded-xl p-4 text-center space-y-1 border"
          style={{ backgroundColor: 'var(--bg-subtle)', borderColor: 'var(--border-color)' }}
        >
          <div className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {m.cshIntentNoPrefix}
            <span className="font-mono-num">{liveIntent.intent_no}</span>
          </div>
          <div className="text-2xl font-bold font-mono-num" style={{ color: 'var(--accent)' }}>
            {isUsdt
              ? `${Number(liveIntent.pay_amount).toFixed(4)} USDT`
              : `${liveIntent.currency === 'USD' ? '$' : '¥'}${Number(liveIntent.pay_amount).toFixed(2)} ${liveIntent.currency}`}
          </div>
          {isUsdt && (
            <div className="text-[11px]" style={{ color: 'var(--ink-secondary)' }}>
              {fmt(m.cshUsdtHint, { amount: Number(liveIntent.amount_cny).toFixed(2) })}
            </div>
          )}
        </div>

        {liveIntent.status === 'pending' &&
        (liveIntent.chainState === 'review' ||
          (proof.isSuccess && proof.variables.id === liveIntent.receiptId)) ? (
          <p role="status">{words[1]}</p>
        ) : deliveryFailed || awaitingDelivery ? (
          <div className="space-y-2.5 text-sm" role="status">
            <div className="rounded-xl p-4" style={{ backgroundColor: 'var(--bg-subtle)' }}>
              {deliveryFailed ? m.cshDeliveryFailedBanner : m.cshAwaitingDeliveryBanner}
            </div>
            {(awaitingDelivery || !hasTerminalOrderFailure(query.data?.order)) && (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleManualCheck()}
                className="px-3 py-2 rounded-xl text-xs font-medium border cursor-pointer inline-flex items-center gap-1.5"
                style={{ borderColor: 'var(--border-color)' }}
              >
                {checking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                {m.cshCheckBtn}
              </button>
            )}
          </div>
        ) : awaitingCredit ? (
          <div className="space-y-2 text-sm" role="status">
            <p>{m.cshAwaitingCreditBanner}</p>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleManualCheck()}
              className="px-3 py-2 rounded-xl text-xs font-medium border cursor-pointer"
              style={{ borderColor: 'var(--border-color)' }}
            >
              {m.cshCheckBtn}
            </button>
          </div>
        ) : liveIntent.status === 'paid' ? (
          <div
            className="rounded-xl p-4 flex items-center gap-3 text-sm"
            style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
          >
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            <span>{m.cshPaidBanner}</span>
          </div>
        ) : liveIntent.status === 'expired' ? (
          <div
            className="rounded-xl p-4 text-sm text-center"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
          >
            {m.cshExpiredBanner}
          </div>
        ) : (
          <div className="space-y-3">
            {qrDataUrl && (
              <div className="flex flex-col items-center gap-2">
                <div
                  className="p-2.5 bg-white rounded-xl border"
                  style={{ borderColor: 'var(--border-color)' }}
                >
                  <img src={qrDataUrl} alt={m.cshQrAlt} className="w-44 h-44" />
                </div>
                <div className="text-[11px] flex items-center gap-1" style={{ color: 'var(--ink-muted)' }}>
                  <Clock className="w-3.5 h-3.5" />
                  <span>{fmt(m.cshValidUntil, { time: liveIntent.expires_at })}</span>
                </div>
              </div>
            )}

            {isUsdt && liveIntent.qr_content && (
              <div className="space-y-2 text-xs">
                <div
                  className="flex items-center justify-between gap-2 p-2.5 rounded-xl border"
                  style={{ borderColor: 'var(--border-color)' }}
                >
                  <div className="truncate">
                    <div className="text-[10px]" style={{ color: 'var(--ink-muted)' }}>
                      {usdtNetworkLabel} {m.cshRecvAddressSuffix}
                    </div>
                    <div className="font-mono-num truncate">{liveIntent.qr_content}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyVal('addr', liveIntent.qr_content)}
                    className="px-2.5 py-1.5 rounded-lg border shrink-0 cursor-pointer inline-flex items-center gap-1"
                    style={{ borderColor: 'var(--border-color)' }}
                  >
                    {copiedField === 'addr' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedField === 'addr' ? m.cshCopied : m.cshCopyAddress}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void copyVal('amt', Number(liveIntent.pay_amount).toFixed(4))}
                  className="w-full py-2 rounded-xl border cursor-pointer inline-flex items-center justify-center gap-1.5"
                  style={{ borderColor: 'var(--border-color)' }}
                >
                  {copiedField === 'amt' ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  {copiedField === 'amt'
                    ? m.cshCopiedAmt
                    : fmt(m.cshCopyAmt, { amount: Number(liveIntent.pay_amount).toFixed(4) })}
                </button>
              </div>
            )}

            {liveIntent.chainState === 'open' && liveIntent.receiptId && (
              <form
                className="space-y-2 text-xs break-all"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (liveIntent.receiptId)
                    proof.mutate({
                      id: liveIntent.receiptId,
                      hash: String(new FormData(e.currentTarget).get('hash')),
                    });
                }}
              >
                <p>
                  {words[2]} · {liveIntent.contract}
                </p>
                <p>
                  {words[3]} ≥ {liveIntent.required}
                </p>
                <input
                  className="acct-input"
                  aria-label="TXID"
                  name="hash"
                  placeholder="TXID"
                  required
                  pattern="(0[xX])?[0-9a-fA-F]{64}"
                />
                <button
                  className="w-full py-2 rounded-xl border cursor-pointer"
                  type="submit"
                  disabled={proof.isPending}
                >
                  {words[0]}
                </button>
                {proof.error && <p role="alert">{m.cshCheckErr}</p>}
              </form>
            )}
            {liveIntent.form && (
              <form method="post" action={liveIntent.form.action} target="_blank" rel="noopener noreferrer">
                {Object.entries(liveIntent.form.fields).map(([name, value]) => (
                  <input key={name} name={name} type="hidden" value={value} />
                ))}
                <button
                  type="submit"
                  className="w-full py-2.5 rounded-xl text-sm font-medium inline-flex items-center justify-center gap-2"
                  style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
                >
                  <ExternalLink className="w-4 h-4" />
                  {m.cshGoPayBtn}
                </button>
              </form>
            )}
            {liveIntent.pay_url && isSafeNavigateUrl(liveIntent.pay_url) && (
              <a
                href={liveIntent.pay_url}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full py-2.5 rounded-xl text-sm font-medium inline-flex items-center justify-center gap-2 no-underline"
                style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
              >
                <ExternalLink className="w-4 h-4" />
                {m.cshGoPayBtn}
              </a>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleManualCheck()}
                className="flex-1 py-2 rounded-xl text-xs font-medium border cursor-pointer inline-flex items-center justify-center gap-1.5"
                style={{ borderColor: 'var(--border-color)' }}
              >
                {checking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                {m.cshCheckBtn}
              </button>

              {__ACCTHUB_SANDBOX__ && liveIntent.sandbox_simulated && handleSimulatePay && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleSimulatePay()}
                  className="flex-1 py-2 rounded-xl text-xs font-medium cursor-pointer inline-flex items-center justify-center gap-1.5"
                  style={{ backgroundColor: 'var(--success)', color: '#FAF9F5' }}
                >
                  {simulating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5" />
                  )}
                  {m.cshSandboxBtn}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
