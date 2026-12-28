/**
 * 会员中心工单对话详情与回复子组件
 */

import { Loader2, Send } from 'lucide-react';
import { lazy, Suspense, useMemo, useState } from 'react';
import { openConfirm } from '../../components/ConfirmDialog';
import { WarrantyStatusBadge } from '../../components/WarrantyStatusBadge';

const LazyTicketOrderCard = lazy(() =>
  import('../../components/TicketOrderCard').then((m) => ({ default: m.TicketOrderCard }))
);

import { useAccountI18n } from '../../i18n/namespaces/account';
import { toast } from '../../lib/toast';
import { useCloseTicketMutation, useReplyTicketMutation } from '../../queries/account.queries';
import type { SupportTicketRecord, TicketMessageRecord } from '../../types';

interface AccountTicketDetailProps {
  ticket: SupportTicketRecord;
  messages: TicketMessageRecord[];
  onBack: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onError?: (msg: string) => void;
}

export function AccountTicketDetail({
  ticket,
  messages,
  onBack,
  onRefresh,
  onToast,
  onError,
}: AccountTicketDetailProps) {
  const acc = useAccountI18n();
  const closeTicketMutation = useCloseTicketMutation();
  const replyTicketMutation = useReplyTicketMutation();
  const statusMeta = useMemo<Record<string, { label: string; bg: string; color: string }>>(
    () => ({
      open: { label: acc.tkStatusOpen, bg: 'var(--accent-soft)', color: 'var(--accent)' },
      agent_replied: { label: acc.tkStatusAgentReplied, bg: 'var(--success-soft)', color: 'var(--success)' },
      escalated: { label: acc.tkStatusEscalated, bg: 'var(--warning-soft)', color: 'var(--warning)' },
      admin_replied: { label: acc.tkStatusAdminReplied, bg: 'var(--success-soft)', color: 'var(--success)' },
      resolved: { label: acc.tkStatusResolved, bg: 'var(--success-soft)', color: 'var(--success)' },
      closed: { label: acc.tkStatusClosed, bg: 'var(--bg-subtle)', color: 'var(--ink-muted)' },
    }),
    [acc]
  );
  const [replyText, setReplyText] = useState('');
  const closing = closeTicketMutation.isPending;
  const replySending = replyTicketMutation.isPending;
  const st = statusMeta[ticket.status] || statusMeta.open;

  const handleCloseTicket = async () => {
    if (closing) return;
    const confirmed = await openConfirm({
      title: acc.tkDetailCloseConfirmTitle,
      description: acc.tkDetailCloseConfirmDesc,
      confirmLabel: acc.tkDetailCloseBtn,
      tone: 'danger',
    });
    if (!confirmed) return;
    onError?.('');
    try {
      await closeTicketMutation.mutateAsync({ id: ticket.id, revision: ticket.last_message_id ?? 0 });
      await onRefresh();
      onToast(acc.tkDetailClosedToast);
    } catch (err) {
      const msg = err instanceof Error ? err.message : acc.tkDetailCloseFailErr;
      onError?.(msg);
      toast.error(msg);
      await onRefresh();
    }
  };

  return (
    <div className="paper-card rounded-2xl p-6 space-y-4">
      <div
        className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b"
        style={{ borderColor: 'var(--border-color)' }}
      >
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono-num text-xs font-semibold">{ticket.ticket_no}</span>
            <span
              className="text-[11px] px-2 py-0.5 rounded-full font-medium"
              style={{ backgroundColor: st.bg, color: st.color }}
            >
              {st.label}
            </span>
            <WarrantyStatusBadge warranty={ticket.order_info?.warranty} compact />
          </div>
          <h2 className="font-editorial text-lg font-semibold mt-1">{ticket.subject}</h2>
        </div>
        <div className="flex items-center gap-2">
          {ticket.status !== 'closed' && ticket.status !== 'resolved' && (
            <button
              type="button"
              disabled={closing || replySending}
              onClick={() => void handleCloseTicket()}
              className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
              style={{ borderColor: 'var(--border-color)' }}
            >
              {closing && <Loader2 className="w-3 h-3 animate-spin" />}
              {closing ? acc.tkDetailClosingBtn : acc.tkDetailCloseBtn}
            </button>
          )}
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border-strong)' }}
          >
            {acc.tkDetailBackBtn}
          </button>
        </div>
      </div>

      {ticket.order_info && (
        <Suspense fallback={null}>
          <LazyTicketOrderCard
            order={ticket.order_info}
            showDeliveredPayload
            title={acc.tkDetailOrderCardTitle}
          />
        </Suspense>
      )}

      <div className="space-y-3 max-h-[380px] overflow-y-auto pr-1">
        {messages.map((m) => {
          const isMe = m.sender_role === 'user';
          return (
            <div
              key={m.id}
              className="p-3.5 rounded-xl border text-xs space-y-1"
              style={{
                borderColor: isMe ? 'var(--border-color)' : 'var(--accent)',
                backgroundColor: isMe ? 'var(--bg-canvas)' : 'var(--accent-soft)',
              }}
            >
              <div
                className="flex items-center justify-between text-[11px]"
                style={{ color: 'var(--ink-muted)' }}
              >
                <strong style={{ color: isMe ? 'var(--ink-primary)' : 'var(--accent)' }}>
                  {m.sender_name}
                </strong>
                <span className="font-mono-num">{m.created_at}</span>
              </div>
              <div className="whitespace-pre-wrap leading-relaxed" style={{ color: 'var(--ink-primary)' }}>
                {m.content}
              </div>
            </div>
          );
        })}
      </div>

      {ticket.status !== 'closed' && (ticket.status !== 'resolved' || ticket.category === 'after_sale') && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!replyText.trim() || replySending) return;
            onError?.('');
            try {
              await replyTicketMutation.mutateAsync({
                id: ticket.id,
                revision: ticket.last_message_id ?? 0,
                content: replyText,
              });
              setReplyText('');
              await onRefresh();
            } catch (err) {
              const msg = err instanceof Error ? err.message : acc.tkDetailReplyFailErr;
              onError?.(msg);
              toast.error(msg);
              await onRefresh();
            }
          }}
          className="flex gap-2 pt-2"
        >
          <input
            type="text"
            aria-label={acc.tkDetailReplyPlaceholder}
            maxLength={1500}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder={acc.tkDetailReplyPlaceholder}
            className="acct-input flex-1 text-xs"
          />
          <button
            type="submit"
            disabled={closing || replySending}
            className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            <Send className="w-3.5 h-3.5" />
            {acc.tkDetailSendBtn}
          </button>
        </form>
      )}
    </div>
  );
}
