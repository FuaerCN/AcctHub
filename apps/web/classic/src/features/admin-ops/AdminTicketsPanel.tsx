/**
 * 全站售后工单总控中心（含上游一键换新补采）
 */

import { useQuery } from '@tanstack/react-query';
import { Headphones, Loader2, Send } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { supportApi } from '../../api/support.api';
import { openConfirm } from '../../components/ConfirmDialog';
import { PaginationBar } from '../../components/ui/PaginationBar';
import { WarrantyStatusBadge } from '../../components/WarrantyStatusBadge';
import { queryKeys } from '../../queries/query-keys';

const loadTicketOrderCard = () =>
  import('../../components/TicketOrderCard').then((m) => ({ default: m.TicketOrderCard }));
const LazyTicketOrderCard = lazy(loadTicketOrderCard);
const TICKET_PAGE_SIZE = 25;

import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminOpsI18n } from '../../i18n/namespaces/admin-ops';
import {
  useAdminTicketDetailQuery,
  useReplaceTicketViaUpstreamMutation,
  useReplyAdminTicketMutation,
  useRetryReplacementEmailMutation,
  useUpdateAdminTicketStatusMutation,
} from '../../queries/admin-ops.queries';
import type { SupportTicketRecord } from '../../types';

export function AdminTicketsPanel({
  showToast,
}: {
  tickets: SupportTicketRecord[];
  showToast: (msg: string) => void;
}) {
  const ao = useAdminOpsI18n();
  const aa = useAdminAgentsI18n();
  const [selectedTicketId, setSelectedTicketId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const inbox = useQuery({
    queryKey: [...queryKeys.adminTickets(), page],
    queryFn: () => supportApi.list(page, true),
  });
  const total = inbox.data?.total ?? 0;
  const pagedTickets = inbox.data?.tickets ?? [];
  const totalPages = Math.max(1, Math.ceil(total / TICKET_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const detailQuery = useAdminTicketDetailQuery(selectedTicketId);
  const replyMutation = useReplyAdminTicketMutation();
  const statusMutation = useUpdateAdminTicketStatusMutation();
  const replaceUpstreamMutation = useReplaceTicketViaUpstreamMutation();
  const retryEmailMutation = useRetryReplacementEmailMutation();
  const active = selectedTicketId !== null ? (detailQuery.data ?? null) : null;
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const activeId = active?.ticket.id;
  const reply = activeId === undefined ? '' : (drafts[activeId] ?? '');
  const replacingUpstream = replaceUpstreamMutation.isPending;
  const retryingEmail = retryEmailMutation.isPending;
  const sending = replyMutation.isPending;
  const updatingStatus = statusMutation.isPending;
  const finalized = active?.ticket.status === 'closed' || active?.ticket.status === 'resolved';

  useEffect(() => {
    if (!detailQuery.error) return;
    showToastRef.current(
      detailQuery.error instanceof Error ? detailQuery.error.message : aa.domActionFailErr
    );
  }, [detailQuery.error, aa.domActionFailErr]);

  return (
    <div className="paper-card rounded-2xl p-6 space-y-4">
      <div
        className="flex items-center justify-between gap-2 pb-3 border-b"
        style={{ borderColor: 'var(--border-color)' }}
      >
        <div className="flex items-center gap-2">
          <Headphones className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <h2 className="font-editorial text-xl font-semibold">{ao.tkTitle}</h2>
        </div>
        <span className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          {ao.tkSubtitle}
        </span>
      </div>

      {selectedTicketId !== null && !active ? (
        <div className="py-10 flex flex-col items-center justify-center gap-3 text-xs">
          {detailQuery.isLoading ? (
            <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
          ) : (
            <button
              type="button"
              onClick={() => setSelectedTicketId(null)}
              className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              {ao.tkBackBtn}
            </button>
          )}
        </div>
      ) : active ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                {fmt(ao.tkMetaLine, {
                  ticketNo: active.ticket.ticket_no,
                  email: active.ticket.contact_email,
                  orderPart: active.ticket.order_no
                    ? fmt(ao.tkMetaOrderPart, { orderNo: active.ticket.order_no })
                    : '',
                })}
              </div>
              <div className="font-semibold text-sm mt-0.5">{active.ticket.subject}</div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={updatingStatus || sending || finalized}
                onClick={async () => {
                  if (updatingStatus || sending || finalized) return;
                  try {
                    await statusMutation.mutateAsync({
                      id: active.ticket.id,
                      revision: active.ticket.last_message_id ?? 0,
                      status: 'resolved',
                    });
                    showToast(ao.tkResolvedToast);
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                    void detailQuery.refetch();
                  }
                }}
                className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
              >
                {ao.tkMarkResolvedBtn}
              </button>
              <button
                type="button"
                onClick={() => setSelectedTicketId(null)}
                className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                {ao.tkBackBtn}
              </button>
            </div>
          </div>

          {active.ticket.order_info ? (
            <Suspense fallback={null}>
              <LazyTicketOrderCard
                order={active.ticket.order_info}
                showDeliveredPayload
                title={ao.tkOrderCardTitle}
                replacingUpstream={replacingUpstream}
                onReplaceViaUpstream={async () => {
                  const ok = await openConfirm({
                    title: ao.tkReplaceConfirmTitle,
                    description: ao.tkReplaceConfirmDesc,
                    detail: fmt(ao.tkReplaceConfirmDetail, {
                      orderNo: active.ticket.order_info?.order_no || '',
                    }),
                    confirmLabel: ao.tkReplaceConfirmBtn,
                    tone: 'accent',
                  });
                  if (!ok) return;
                  try {
                    const res = await replaceUpstreamMutation.mutateAsync({
                      ticketId: active.ticket.id,
                      payload: { quantity: 1, revision: active.ticket.last_message_id ?? 0 },
                    });
                    if (res.status !== 'delivered' && !['pending', 'timeout_unknown'].includes(res.status)) {
                      throw new Error(res.errorMessage || ao.tkReplaceFailErr);
                    }
                    showToast(
                      res.status !== 'delivered'
                        ? ao.tkReplacePendingToast
                        : [
                            fmt(ao.tkReplaceOkToast, {
                              upstreamOrderNo: res.upstreamOrderNo,
                              cost: res.cost,
                            }),
                            res.mailStatus === 'sent' ? ao.tkReplaceMailSent : ao.tkReplaceMailUnconfirmed,
                          ].join(' ')
                    );
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : ao.tkReplaceFailErr);
                  }
                }}
              />
            </Suspense>
          ) : active.ticket.order_no ? (
            <div
              className="p-3 rounded-xl border text-xs"
              style={{
                borderColor: 'var(--warning)',
                backgroundColor: 'var(--warning-soft)',
                color: 'var(--warning)',
              }}
            >
              {ao.tkOrderMissingPrefix}
              <span className="font-mono-num font-semibold">{active.ticket.order_no}</span>
              {ao.tkOrderMissingSuffix}
            </div>
          ) : null}

          {active.replacementMailStatus && active.replacementMailStatus !== 'sent' && (
            <button
              type="button"
              disabled={retryingEmail}
              className="text-xs underline cursor-pointer disabled:opacity-50"
              onClick={async () => {
                if (retryingEmail) return;
                try {
                  const result = await retryEmailMutation.mutateAsync(active.ticket.id);
                  showToast(
                    result.mailStatus === 'sent' ? ao.tkReplaceMailSent : ao.tkReplaceMailUnconfirmed
                  );
                } catch (err) {
                  showToast(err instanceof Error ? err.message : ao.tkReplaceMailUnconfirmed);
                }
              }}
            >
              {ao.tkReplaceMailRetry}
            </button>
          )}

          <div className="space-y-2.5 max-h-[360px] overflow-y-auto pr-1">
            {active.messages.map((m) => (
              <div
                key={m.id}
                className="p-3 rounded-xl border text-xs space-y-1"
                style={{
                  borderColor: m.sender_role === 'admin' ? 'var(--accent)' : 'var(--border-color)',
                  backgroundColor: m.sender_role === 'admin' ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                }}
              >
                <div
                  className="flex items-center justify-between text-[11px]"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  <strong style={{ color: 'var(--ink-primary)' }}>{m.sender_name}</strong>
                  <span className="font-mono-num">{m.created_at}</span>
                </div>
                <div className="whitespace-pre-wrap">{m.content}</div>
              </div>
            ))}
          </div>

          {!finalized && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const ticketId = active.ticket.id;
                if (ticketId !== selectedTicketId || !reply.trim() || sending) return;
                try {
                  await replyMutation.mutateAsync({
                    id: ticketId,
                    revision: active.ticket.last_message_id ?? 0,
                    content: reply,
                    status: 'admin_replied',
                  });
                  setDrafts((previous) =>
                    previous[ticketId] === reply ? { ...previous, [ticketId]: '' } : previous
                  );
                  showToast(ao.tkRepliedToast);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                  void detailQuery.refetch();
                }
              }}
              className="flex gap-2"
            >
              <input
                aria-label={ao.tkReplyPh}
                type="text"
                maxLength={1500}
                value={reply}
                onChange={(e) => {
                  const value = e.target.value;
                  setDrafts((previous) => ({ ...previous, [active.ticket.id]: value }));
                }}
                placeholder={ao.tkReplyPh}
                className="acct-input flex-1 text-xs"
              />
              <button
                type="submit"
                disabled={sending || updatingStatus}
                className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
                style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
              >
                <Send className="w-3.5 h-3.5" />
                {ao.tkSendReplyBtn}
              </button>
            </form>
          )}
        </div>
      ) : inbox.isLoading ? (
        <Loader2 className="animate-spin" />
      ) : inbox.isError ? (
        <p role="alert">{inbox.error.message}</p>
      ) : pagedTickets.length === 0 ? (
        <p className="text-xs py-10 text-center" style={{ color: 'var(--ink-muted)' }}>
          {ao.tkEmpty}
        </p>
      ) : (
        <div className="space-y-2">
          {pagedTickets.map((tk) => (
            <button
              key={tk.id}
              type="button"
              onMouseEnter={() => void loadTicketOrderCard()}
              onFocus={() => void loadTicketOrderCard()}
              onClick={() => setSelectedTicketId(tk.id)}
              className="w-full p-3.5 rounded-xl border text-left flex items-center justify-between gap-3 cursor-pointer"
              style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap text-[11px]">
                  <span className="font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                    {tk.ticket_no}
                  </span>
                  <span
                    className="px-2 py-0.5 rounded-full font-medium"
                    style={{
                      backgroundColor:
                        tk.status === 'escalated'
                          ? 'var(--warning-soft)'
                          : tk.status === 'resolved' || tk.status === 'closed'
                            ? 'var(--success-soft)'
                            : 'var(--accent-soft)',
                      color:
                        tk.status === 'escalated'
                          ? 'var(--warning)'
                          : tk.status === 'resolved' || tk.status === 'closed'
                            ? 'var(--success)'
                            : 'var(--accent)',
                    }}
                  >
                    {tk.status === 'escalated'
                      ? ao.tkStatusEscalated
                      : tk.status === 'open'
                        ? ao.tkStatusOpen
                        : tk.status === 'resolved'
                          ? ao.tkStatusResolved
                          : tk.status === 'closed'
                            ? ao.tkStatusClosed
                            : ao.tkStatusReplied}
                  </span>
                  {tk.site_slug ? (
                    <span className="font-mono-num" style={{ color: 'var(--ink-muted)' }}>
                      {fmt(ao.tkSiteTenantTag, { slug: tk.site_slug })}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--ink-muted)' }}>{ao.tkDirectCustomer}</span>
                  )}
                  <WarrantyStatusBadge warranty={tk.order_info?.warranty} compact />
                </div>
                <div className="text-xs font-semibold mt-1 truncate">{tk.subject}</div>
                <div
                  className="text-[11px] flex items-center gap-1.5 flex-wrap mt-0.5"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  <span>{tk.contact_email}</span>
                  {tk.order_info ? (
                    <>
                      <span>·</span>
                      <span className="font-mono-num font-medium" style={{ color: 'var(--ink-primary)' }}>
                        {fmt(ao.tkOrderNoLabel, { orderNo: tk.order_info.order_no })}
                      </span>
                      <span className="truncate max-w-[260px]">
                        （{tk.order_info.product_title} · ¥{Number(tk.order_info.total_amount).toFixed(2)}）
                      </span>
                    </>
                  ) : tk.order_no ? (
                    <span className="font-mono-num">{fmt(ao.tkOrderNoInline, { orderNo: tk.order_no })}</span>
                  ) : null}
                </div>
              </div>
              <span className="text-[11px] font-mono-num shrink-0" style={{ color: 'var(--ink-muted)' }}>
                {tk.updated_at}
              </span>
            </button>
          ))}
          <PaginationBar page={safePage} totalPages={totalPages} totalItems={total} onPageChange={setPage} />
        </div>
      )}
    </div>
  );
}
