/**
 * 按卡密明文内容反查归属商品与订单弹窗（售后防骗核验）
 */

import { Loader2, Search, X } from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CardLookupMatch } from '../../api/admin-risk.api';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useCommonModalsI18n } from '../../i18n/namespaces/common-modals';
import { useRiskControlI18n } from '../../i18n/namespaces/risk-control';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../../lib/uiHelpers';
import { useAdminCardLookupMutation } from '../../queries/admin-ops.queries';

export function AdminCardLookupModal({
  open,
  onClose,
  showToast,
}: {
  open: boolean;
  onClose: () => void;
  showToast: (msg: string) => void;
}) {
  const rf = useRiskControlI18n();
  const aa = useAdminAgentsI18n();
  const m = useCommonModalsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const lookupMutation = useAdminCardLookupMutation();
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<CardLookupMatch[] | null>(null);
  const loading = lookupMutation.isPending;
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const busyRef = useRef(false);
  const closingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      busyRef.current = false;
      closingRef.current = false;
    };
  }, []);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    const closeSeq = ++reqSeqRef.current;
    busyRef.current = false;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (mountedRef.current && reqSeqRef.current === closeSeq) {
          onClose();
        }
      })
      .finally(() => {
        if (reqSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  }, [onClose]);

  useEffect(() => {
    reqSeqRef.current += 1;
    busyRef.current = false;
    closingRef.current = false;
    if (!open) {
      setQuery('');
      setMatches(null);
    }
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      openDialogModal(dlg);
    } else if (dlg.open) {
      dlg.close?.();
    }
    return attachDialogLightDismissFallback(dlg, onClose);
  }, [open, onClose]);

  if (!open) return null;

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (query.trim().length < 3 || loading || busyRef.current) return;
    const reqSeq = ++reqSeqRef.current;
    busyRef.current = true;
    try {
      const res = await lookupMutation.mutateAsync(query.trim());
      if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
      setMatches(res.matches);
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (reqSeqRef.current === reqSeq) {
        busyRef.current = false;
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="admin-card-lookup-title"
      className="acct-dialog acct-dialog-wide"
    >
      <div className="w-full max-h-[84vh] flex flex-col overflow-hidden text-xs">
        <div
          className="px-6 py-4 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <h3 id="admin-card-lookup-title" className="font-editorial text-lg font-semibold">
            {rf.cardLookupTitle}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            aria-label={m.closeBtnAria}
            className="p-1.5 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-6 space-y-4 overflow-y-auto flex-1">
          <form onSubmit={handleSearch} className="flex gap-2">
            <input
              type="text"
              minLength={3}
              required
              aria-label={rf.cardLookupTitle}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={rf.cardLookupPlaceholder}
              className="acct-input font-mono-num flex-1"
            />
            <button
              type="submit"
              disabled={loading || query.trim().length < 3}
              className="px-4 py-2 rounded-xl font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              {loading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Search className="w-3.5 h-3.5" />
              )}
              {rf.cardLookupSearchBtn}
            </button>
          </form>

          {matches !== null &&
            (matches.length === 0 ? (
              <p className="py-8 text-center" style={{ color: 'var(--ink-muted)' }}>
                {rf.cardLookupEmpty}
              </p>
            ) : (
              <div className="space-y-2">
                {matches.map((m) => (
                  <div
                    key={m.card_id}
                    className="p-3.5 rounded-xl border space-y-1"
                    style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        {m.product_title} ({m.spec_id})
                      </span>
                      <span
                        className="px-2 py-0.5 rounded-full font-mono-num text-[10.5px]"
                        style={{
                          backgroundColor:
                            m.status === 'available' ? 'var(--success-soft)' : 'var(--accent-soft)',
                          color: m.status === 'available' ? 'var(--success)' : 'var(--accent)',
                        }}
                      >
                        {m.is_loop ? rf.cardLoopBadge : m.status}
                      </span>
                    </div>
                    <div className="font-mono-num text-[11.5px] break-all">{m.card_content}</div>
                    {m.order_no && (
                      <div className="font-mono-num text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                        Order: {m.order_no} · {m.contact_email || '-'} · IP: {m.buyer_ip || '-'} ·{' '}
                        {m.sold_at || ''}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
        </div>
      </div>
    </dialog>
  );
}
