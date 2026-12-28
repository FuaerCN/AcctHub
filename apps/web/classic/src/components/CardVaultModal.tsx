import { Check, Copy, Download, KeyRound, Loader2, Plus, Repeat, Trash2, X } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { adminRiskApi } from '../api/admin-risk.api';
import { fmt } from '../i18n';
import { useAdminAgentsI18n } from '../i18n/namespaces/admin-agents';
import { useAdminCatalogI18n } from '../i18n/namespaces/admin-catalog';
import { useRiskControlI18n } from '../i18n/namespaces/risk-control';
import { toast } from '../lib/toast';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../lib/uiHelpers';
import { useAdminCardsQuery, useDeleteCardMutation, useImportCardsMutation } from '../queries/admin.queries';

interface CardVaultModalProps {
  open: boolean;
  product: { id: number; title: string; specs: Array<{ id: string; name: string }> } | null;
  onClose: () => void;
  onChanged: () => void;
}

export function CardVaultModal({ open, product, onClose, onChanged }: CardVaultModalProps) {
  const act = useAdminCatalogI18n();
  const rf = useRiskControlI18n();
  const aa = useAdminAgentsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const scopeSeqRef = useRef(0);
  const importBusyRef = useRef(false);
  const exportBusyRef = useRef(false);
  const deleteBusyRef = useRef(false);
  const closingRef = useRef(false);
  const [specId, setSpecId] = useState('default');
  const [lines, setLines] = useState('');
  const [dedupe, setDedupe] = useState(true);
  const [isLoop, setIsLoop] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [importFeedback, setImportFeedback] = useState('');
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const cardsQuery = useAdminCardsQuery(product?.id ?? null, open && Boolean(product));
  const importMutation = useImportCardsMutation();
  const deleteMutation = useDeleteCardMutation();
  const cards = cardsQuery.data?.cards ?? [];
  const loading = cardsQuery.isLoading;
  const importing = importMutation.isPending;
  const productId = product?.id ?? null;
  const firstSpecId = product?.specs?.[0]?.id || 'default';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeSeqRef.current += 1;
      importBusyRef.current = false;
      exportBusyRef.current = false;
      deleteBusyRef.current = false;
      closingRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    scopeSeqRef.current += 1;
    importBusyRef.current = false;
    exportBusyRef.current = false;
    deleteBusyRef.current = false;
    closingRef.current = false;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setExporting(false);
    setDeletingId(null);
    setCopiedId(null);
    if (open && productId !== null) {
      setSpecId(firstSpecId);
      setLines('');
      setImportFeedback('');
    }
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && productId !== null && !dialog.open) {
      openDialogModal(dialog);
    } else if ((!open || productId === null) && dialog.open) {
      void closeDialogSmoothly(dialog);
    }
  }, [open, productId, firstSpecId]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return attachDialogLightDismissFallback(
      dialog,
      onClose,
      () => !importBusyRef.current && !deleteBusyRef.current
    );
  }, [onClose]);

  const handleClose = () => {
    if (importBusyRef.current || deleteBusyRef.current || closingRef.current) return;
    closingRef.current = true;
    const closeSeq = ++scopeSeqRef.current;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (mountedRef.current && scopeSeqRef.current === closeSeq) {
          onClose();
        }
      })
      .finally(() => {
        if (scopeSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!product || !lines.trim() || importing || importBusyRef.current) return;
    const reqSeq = scopeSeqRef.current;
    importBusyRef.current = true;
    try {
      const result = await importMutation.mutateAsync({
        productId: product.id,
        specId,
        lines,
        options: { is_loop: isLoop, dedupe },
      });
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      setImportFeedback(
        fmt(act.cvImportResult, {
          imported: result.imported,
          duplicates: result.duplicates,
          samples: result.rejected_samples,
        })
      );
      setLines('');
      onChanged();
    } catch (err) {
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      toast.error(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (scopeSeqRef.current === reqSeq) {
        importBusyRef.current = false;
      }
    }
  };

  const handleExportTxt = async () => {
    if (!product || exporting || exportBusyRef.current) return;
    const reqSeq = scopeSeqRef.current;
    const targetProductId = product.id;
    const targetSpecId = specId;
    exportBusyRef.current = true;
    setExporting(true);
    try {
      const blob = await adminRiskApi.exportCardsTxt(targetProductId, targetSpecId);
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `product-${targetProductId}-${targetSpecId}-cards.txt`;
      a.click();
      URL.revokeObjectURL(url);
      setImportFeedback(rf.cardExportDoneToast);
    } catch (err) {
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      toast.error(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (scopeSeqRef.current === reqSeq) {
        exportBusyRef.current = false;
        if (mountedRef.current) setExporting(false);
      }
    }
  };

  const handleCopyCard = async (cardId: number, content: string) => {
    const reqSeq = scopeSeqRef.current;
    try {
      await navigator.clipboard.writeText(content);
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      setCopiedId(cardId);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current && scopeSeqRef.current === reqSeq) {
          setCopiedId(null);
        }
      }, 1400);
    } catch (err) {
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      toast.error(err instanceof Error ? err.message : aa.domActionFailErr);
    }
  };

  const handleDeleteCard = async (cardId: number) => {
    if (!product || deletingId !== null || deleteBusyRef.current) return;
    const reqSeq = scopeSeqRef.current;
    deleteBusyRef.current = true;
    setDeletingId(cardId);
    try {
      await deleteMutation.mutateAsync({ cardId, productId: product.id });
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      onChanged();
    } catch (err) {
      if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;
      toast.error(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      if (scopeSeqRef.current === reqSeq) {
        deleteBusyRef.current = false;
        if (mountedRef.current) setDeletingId(null);
      }
    }
  };

  const availableCount = cards.filter((c) => c.status === 'available').length;
  const vaultBusy = importing || deletingId !== null;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: vaultBusy ? 'none' : 'any' } as Record<string, string>)}
      aria-labelledby="card-vault-title"
      className="acct-dialog acct-dialog-wide"
    >
      <div className="p-6 space-y-5 max-h-[86vh] flex flex-col">
        <div
          className="flex items-start justify-between gap-3 pb-4 border-b shrink-0"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--accent)' }}>
              <KeyRound className="w-4 h-4" />
              {fmt(act.cvHeaderCount, { available: availableCount, total: cards.length })}
            </div>
            <h2 id="card-vault-title" className="font-editorial text-xl font-semibold mt-0.5">
              {product?.title}
            </h2>
          </div>
          <button
            type="button"
            disabled={vaultBusy}
            onClick={handleClose}
            className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
            aria-label={act.cvCloseAria}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 批量导入卡密表单 */}
        <form onSubmit={handleImport} className="space-y-3 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold">{act.cvSpecLabel}</span>
              <select
                aria-label={act.cvSpecLabel}
                value={specId}
                onChange={(e) => setSpecId(e.target.value)}
                className="acct-input py-1.5 text-xs w-auto"
              >
                {(product?.specs?.length
                  ? product.specs
                  : [{ id: 'default', name: act.cvDefaultSpecName }]
                ).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
            {product && availableCount > 0 && (
              <button
                type="button"
                disabled={exporting}
                onClick={() => void handleExportTxt()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-canvas)' }}
              >
                {exporting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                {rf.cardExportTxtBtn}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={dedupe} onChange={(e) => setDedupe(e.target.checked)} />
              <span>{rf.cardDedupeLabel}</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={isLoop} onChange={(e) => setIsLoop(e.target.checked)} />
              <Repeat className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>{rf.cardLoopLabel}</span>
            </label>
          </div>

          <textarea
            aria-label={act.cvTextareaPlaceholder}
            rows={4}
            value={lines}
            onChange={(e) => setLines(e.target.value)}
            placeholder={act.cvTextareaPlaceholder}
            className="acct-input font-mono-num text-xs"
          />

          <button
            type="submit"
            disabled={importing || !lines.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {importing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            {act.cvImportBtn}
          </button>
          {importFeedback && (
            <p role="status" className="text-xs">
              {importFeedback}
            </p>
          )}
        </form>

        {/* 实时卡密列表 */}
        <div
          className="border-t pt-4 overflow-y-auto flex-1 min-h-0"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div className="text-xs font-semibold mb-2">{act.cvListTitle}</div>
          {loading ? (
            <div className="py-8 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          ) : cards.length === 0 ? (
            <p className="text-xs py-6 text-center" style={{ color: 'var(--ink-muted)' }}>
              {act.cvEmpty}
            </p>
          ) : (
            <div className="space-y-1.5">
              {cards.map((card) => (
                <div
                  key={card.id}
                  className="p-2.5 rounded-xl border flex items-center justify-between gap-3 text-xs"
                  style={{
                    borderColor: 'var(--border-color)',
                    backgroundColor: card.status === 'available' ? 'var(--bg-canvas)' : 'var(--bg-subtle)',
                    opacity: card.status === 'available' ? 1 : 0.72,
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 mb-0.5">
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                        style={{
                          backgroundColor:
                            card.status === 'available' ? 'var(--success-soft)' : 'var(--bg-surface)',
                          color: card.status === 'available' ? 'var(--success)' : 'var(--ink-muted)',
                        }}
                      >
                        {card.status === 'available'
                          ? act.cvStatusAvailable
                          : fmt(act.cvStatusSold, { orderNo: card.order_no || '' })}
                      </span>
                      <span className="text-[10.5px] font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                        {fmt(act.cvSpecTag, { specId: card.spec_id })}
                      </span>
                      {Number(card.is_loop || 0) === 1 && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium inline-flex items-center gap-0.5"
                          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          <Repeat className="w-2.5 h-2.5" />
                          {rf.cardLoopBadge}
                        </span>
                      )}
                    </div>
                    <div className="font-mono-num text-[11.5px] truncate">{card.card_content}</div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleCopyCard(card.id, card.card_content)}
                      className="p-1.5 rounded-lg cursor-pointer"
                      style={{ color: 'var(--ink-secondary)' }}
                      aria-label={act.cvCopyAria}
                    >
                      {copiedId === card.id ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={deletingId !== null}
                      onClick={() => void handleDeleteCard(card.id)}
                      className="p-1.5 rounded-lg cursor-pointer disabled:opacity-50"
                      style={{ color: 'var(--danger)' }}
                      aria-label={act.cvDeleteAria}
                    >
                      {deletingId === card.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
