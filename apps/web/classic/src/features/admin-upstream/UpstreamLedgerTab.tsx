import { upstreamApi } from '../../api/upstream.api';
import { displayBudget, note, parseBudget } from '../../api/upstream-console';
import { useAdminUpstreamDrawerI18n } from '../../i18n/namespaces/admin-upstream-drawer';
/**
 * 上游采购日预算、异常待履约队列与全量幂等对账台账视图
 */

import { useState } from 'react';
import type {
  UpstreamExceptionOrderRecord,
  UpstreamOrderLedgerRecord,
  UpstreamSourceRecord,
} from '../../api/upstream.api';
import { fmt } from '../../i18n';
import { useAdminUpstreamI18n } from '../../i18n/namespaces/admin-upstream';
import { usePollUpstreamOrderMutation } from '../../queries/upstream.queries';
import { UpstreamAccess } from './UpstreamAccess';
import { UpstreamExceptionQueue } from './UpstreamExceptionQueue';

interface UpstreamLedgerTabProps {
  budget?: { day: string; version: number; cents: string; spent: string; held: string; remaining: string };
  exceptionOrders: UpstreamExceptionOrderRecord[];
  upOrders: UpstreamOrderLedgerRecord[];
  sources: UpstreamSourceRecord[];
  ledgerLoading: boolean;
  onRefresh: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function UpstreamLedgerTab({
  budget,
  exceptionOrders,
  upOrders,
  sources,
  ledgerLoading,
  onRefresh,
  showToast,
}: UpstreamLedgerTabProps) {
  const au = useAdminUpstreamI18n();
  const d = useAdminUpstreamDrawerI18n();
  const [saving, setSaving] = useState(false);
  const pollOrderMutation = usePollUpstreamOrderMutation();
  const [pollingLedgerId, setPollingLedgerId] = useState<number | null>(null);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {(['cents', 'spent', 'held', 'remaining'] as const)
          .map((field, i) => ({
            label: note(6 + i),
            value: budget ? `¥${displayBudget(budget[field])}` : '—',
          }))
          .map((k) => (
            <div key={k.label} className="paper-card rounded-2xl p-4">
              <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                {k.label}
              </div>
              <div
                className="font-mono-num text-xl font-semibold mt-1"
                style={{ color: 'var(--ink-primary)' }}
              >
                {k.value}
              </div>
            </div>
          ))}
      </div>

      {budget && (
        <form
          key={budget.version}
          className="paper-card rounded-2xl p-4 flex flex-wrap items-end gap-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            if (saving) return;
            const input = new FormData(e.currentTarget);
            setSaving(true);
            try {
              await upstreamApi.setBudget({
                version: budget.version,
                cents: parseBudget(String(input.get('budget'))),
              });
              await onRefresh();
              showToast(fmt(d.updatedToast, { name: note(6) }));
            } catch (error) {
              showToast(error instanceof Error ? error.message : d.saveFailedFallback);
            } finally {
              setSaving(false);
            }
          }}
        >
          <label>
            {note(6)} · {budget.day} UTC (¥)
            <input
              name="budget"
              required
              className="acct-input font-mono-num mt-1"
              inputMode="decimal"
              defaultValue={displayBudget(budget.cents)}
            />
          </label>
          <button
            type="submit"
            disabled={saving || ledgerLoading}
            className="px-4 py-2 rounded-lg text-white font-semibold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {saving ? d.savingBtn : d.saveOnlyBtn}
          </button>
        </form>
      )}
      <UpstreamAccess onRefresh={onRefresh} showToast={showToast} />
      {exceptionOrders.length ? (
        <UpstreamExceptionQueue
          exceptionOrders={exceptionOrders}
          upOrders={upOrders}
          sources={sources}
          ledgerLoading={ledgerLoading}
          onRefresh={onRefresh}
          showToast={showToast}
        />
      ) : (
        <p className="text-xs">{note(10)}</p>
      )}

      <div className="paper-card rounded-2xl p-5 space-y-3 overflow-x-auto">
        <h3 className="font-editorial text-lg font-semibold">{au.ledgerTitle}</h3>
        {upOrders.length === 0 ? (
          <p className="text-xs py-6 text-center" style={{ color: 'var(--ink-muted)' }}>
            {au.ledgerEmpty}
          </p>
        ) : (
          <table className="w-full text-xs text-left">
            <thead>
              <tr
                className="border-b"
                style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
              >
                <th className="py-2 pr-3">{au.colTimePurpose}</th>
                <th className="py-2 pr-3">{au.colLocalOrderKey}</th>
                <th className="py-2 pr-3">{au.colSourceUpNo}</th>
                <th className="py-2 pr-3">{au.colCostQty}</th>
                <th className="py-2 pr-3">{au.colLedgerStatus}</th>
                <th className="py-2 text-right">{au.colLedgerOps}</th>
              </tr>
            </thead>
            <tbody>
              {upOrders.map((u) => (
                <tr
                  key={u.id}
                  className="border-b last:border-b-0"
                  style={{ borderColor: 'var(--border-color)' }}
                >
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <div className="font-mono-num text-[11px]">{u.created_at}</div>
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    >
                      {u.purpose === 'restock_pull'
                        ? au.purposeRestock
                        : u.purpose === 'after_sale_replace'
                          ? au.purposeReplace
                          : u.purpose === 'manual_retry'
                            ? au.purposeRetry
                            : au.purposeDirect}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono-num">
                    <div className="font-semibold">{u.local_order_no || '—'}</div>
                    <div className="text-[10.5px]" style={{ color: 'var(--ink-muted)' }}>
                      {u.idempotency_out_trade_no}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3">
                    <div className="font-medium">{u.source_name}</div>
                    <div className="text-[11px] font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                      {u.upstream_order_no || '—'}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 font-mono-num">
                    ¥{Number(u.upstream_cost).toFixed(2)} × {u.quantity}
                  </td>
                  <td className="py-2.5 pr-3">
                    <span
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                      style={{
                        backgroundColor:
                          u.status === 'succeeded'
                            ? 'var(--success-soft)'
                            : u.status === 'failed'
                              ? 'var(--danger-soft)'
                              : 'var(--warning-soft)',
                        color:
                          u.status === 'succeeded'
                            ? 'var(--success)'
                            : u.status === 'failed'
                              ? 'var(--danger)'
                              : 'var(--warning)',
                      }}
                    >
                      {u.status}
                    </span>
                    {u.error_message && (
                      <div
                        className="text-[10.5px] mt-0.5 max-w-[200px] truncate"
                        style={{ color: 'var(--danger)' }}
                        title={u.error_message}
                      >
                        {u.error_message}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 text-right whitespace-nowrap">
                    {(u.status === 'pending' || u.status === 'timeout_unknown') && (
                      <button
                        type="button"
                        disabled={pollingLedgerId === u.id}
                        onClick={async () => {
                          if (pollingLedgerId !== null) return;
                          setPollingLedgerId(u.id);
                          try {
                            const res = await pollOrderMutation.mutateAsync(u.id);
                            showToast(fmt(au.ledgerPollToast, { status: res.status }));
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : au.ledgerPollFailed);
                          } finally {
                            setPollingLedgerId(null);
                          }
                        }}
                        className="px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer disabled:opacity-50"
                        style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                      >
                        {au.ledgerPollBtn}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
