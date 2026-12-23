/**
 * 本地演示收银台扫码弹窗（基于原生 Top-Layer <dialog> 焦点陷阱与 Escape 键盘无障碍支持）
 */

import { Loader2, QrCode, ShieldAlert, X } from 'lucide-react';
import QRCode from 'qrcode';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../lib/uiHelpers';

interface DemoCashierModalProps {
  open: boolean;
  amount: number;
  productTitle: string;
  specName: string;
  quantity: number;
  contactEmail: string;
  submitting: boolean;
  onCancel: () => void;
  onConfirmPay: () => void;
}

export function DemoCashierModal({
  open,
  amount,
  productTitle,
  specName,
  quantity,
  contactEmail,
  submitting,
  onCancel,
  onConfirmPay,
}: DemoCashierModalProps) {
  const m = useCommonModalsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const [channel, setChannel] = useState<'alipay' | 'wechat'>('alipay');
  const [qrDataUrl, setQrDataUrl] = useState('');

  const requestClose = useCallback(() => {
    if (submittingRef.current) return;
    void closeDialogSmoothly(dialogRef.current).then(onCancel);
  }, [onCancel]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      openDialogModal(dlg);
    } else if (dlg.open && typeof dlg.close === 'function') {
      dlg.close();
    }
    return attachDialogLightDismissFallback(dlg, () => {
      if (!submittingRef.current) onCancel();
    });
  }, [open, onCancel]);

  useEffect(() => {
    if (!open) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    const uri = `accthub://sandbox-pay/${channel}?amount=${amount.toFixed(2)}&qty=${quantity}`;
    void QRCode.toDataURL(uri, { width: 210, margin: 1 })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, channel, amount, quantity]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: submitting ? 'none' : 'any' } as Record<string, string>)}
      aria-labelledby="demo-cashier-title"
      aria-label={m.cshDialogAria}
      className="acct-dialog"
      style={{ maxWidth: 'min(92vw, 28rem)' }}
    >
      <div className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div
              className="text-[11px] font-mono-num uppercase tracking-wider"
              style={{ color: 'var(--accent)' }}
            >
              {m.demoCashierBadge}
            </div>
            <h3 id="demo-cashier-title" className="font-editorial text-xl font-semibold mt-0.5">
              {m.demoCashierTitle}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={requestClose}
            className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer shrink-0"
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
          <div className="text-xs truncate" style={{ color: 'var(--ink-secondary)' }}>
            {productTitle} · {specName} × {quantity}
          </div>
          <div className="text-2xl font-bold font-mono-num" style={{ color: 'var(--accent)' }}>
            ¥{amount.toFixed(2)}
          </div>
          <div className="text-[11px] truncate" style={{ color: 'var(--ink-muted)' }}>
            {m.demoCashierEmailLabel}：{contactEmail}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={submitting}
            aria-pressed={channel === 'alipay'}
            onClick={() => setChannel('alipay')}
            className="py-2 rounded-xl border text-xs font-medium cursor-pointer disabled:opacity-50"
            style={{
              borderColor: channel === 'alipay' ? 'var(--accent)' : 'var(--border-color)',
              backgroundColor: channel === 'alipay' ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              color: channel === 'alipay' ? 'var(--accent)' : 'var(--ink-secondary)',
            }}
          >
            {m.demoCashierChannelAlipay}
          </button>
          <button
            type="button"
            disabled={submitting}
            aria-pressed={channel === 'wechat'}
            onClick={() => setChannel('wechat')}
            className="py-2 rounded-xl border text-xs font-medium cursor-pointer disabled:opacity-50"
            style={{
              borderColor: channel === 'wechat' ? 'var(--accent)' : 'var(--border-color)',
              backgroundColor: channel === 'wechat' ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              color: channel === 'wechat' ? 'var(--accent)' : 'var(--ink-secondary)',
            }}
          >
            {m.demoCashierChannelWechat}
          </button>
        </div>

        <div className="flex flex-col items-center gap-2">
          <div className="p-2.5 bg-white rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
            {qrDataUrl ? (
              <img src={qrDataUrl} alt={m.cshQrAlt} className="w-44 h-44" />
            ) : (
              <div className="w-44 h-44 flex items-center justify-center" aria-hidden="true">
                <QrCode className="w-10 h-10 opacity-40" />
              </div>
            )}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
            {m.demoCashierQrHint}
          </div>
        </div>

        <div
          className="rounded-xl p-3 text-[11px] leading-relaxed flex items-start gap-2"
          style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
        >
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{m.demoCashierHint}</span>
        </div>

        <div className="flex gap-2.5 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={requestClose}
            className="px-4 py-2.5 rounded-xl border text-xs font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-color)', color: 'var(--ink-secondary)' }}
          >
            {m.demoCashierCancelBtn}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onConfirmPay}
            className="flex-1 py-2.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5 disabled:opacity-55"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            {submitting ? m.demoCashierPayingBtn : m.demoCashierConfirmBtn}
          </button>
        </div>
      </div>
    </dialog>
  );
}
