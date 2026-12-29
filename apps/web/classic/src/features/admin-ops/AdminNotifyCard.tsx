/**
 * Telegram / Webhook 运营告警引擎配置卡片
 */

import { Bell, CheckCircle2, Loader2, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminOpsI18n } from '../../i18n/namespaces/admin-ops';
import {
  useTestAdminNotifyMutation,
  useUpdateAdminNotifyConfigMutation,
} from '../../queries/admin-ops.queries';

export interface NotifyConfigState {
  tg_has_token: boolean;
  tg_token_masked: string;
  tg_chat_id: string;
  webhook_url: string;
  events: string[];
  low_stock_threshold: number;
}

export function AdminNotifyCard({
  notifyConfig,
  showToast,
}: {
  notifyConfig?: NotifyConfigState;
  showToast: (msg: string) => void;
}) {
  const ao = useAdminOpsI18n();
  const aa = useAdminAgentsI18n();
  const updateNotifyMutation = useUpdateAdminNotifyConfigMutation();
  const testNotifyMutation = useTestAdminNotifyMutation();
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState(notifyConfig?.tg_chat_id || '');
  const [webhookUrl, setWebhookUrl] = useState(notifyConfig?.webhook_url || '');
  const [threshold, setThreshold] = useState<string>(String(notifyConfig?.low_stock_threshold ?? 3));
  const [events, setEvents] = useState<string[]>(
    notifyConfig?.events || ['new_order', 'new_ticket', 'low_stock', 'withdrawal', 'restock']
  );
  const saving = updateNotifyMutation.isPending;
  const testing = testNotifyMutation.isPending;

  useEffect(() => {
    if (!notifyConfig) return;
    setTgChatId(notifyConfig.tg_chat_id || '');
    setWebhookUrl(notifyConfig.webhook_url || '');
    setThreshold(String(notifyConfig.low_stock_threshold ?? 3));
    if (Array.isArray(notifyConfig.events)) setEvents(notifyConfig.events);
  }, [notifyConfig]);

  const toggleEvent = (ev: string) => {
    setEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  };

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (saving) return;
        try {
          const parsedThreshold = Number(threshold);
          const safeThreshold =
            Number.isFinite(parsedThreshold) && parsedThreshold >= 0 ? parsedThreshold : 3;
          await updateNotifyMutation.mutateAsync({
            tg_bot_token: tgToken.trim() || undefined,
            tg_chat_id: tgChatId,
            webhook_url: webhookUrl,
            events,
            low_stock_threshold: safeThreshold,
          });
          setTgToken('');
          showToast(ao.notSavedToast);
        } catch (err) {
          showToast(err instanceof Error ? err.message : aa.domActionFailErr);
        }
      }}
      className="paper-card rounded-2xl p-6 space-y-4 mt-6"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b"
        style={{ borderColor: 'var(--border-color)' }}
      >
        <div className="flex items-center gap-2">
          <Bell className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <h2 className="font-editorial text-xl font-semibold">{ao.notTitle}</h2>
        </div>
        <button
          type="button"
          disabled={testing}
          onClick={async () => {
            if (testing) return;
            try {
              await testNotifyMutation.mutateAsync();
              showToast(ao.notTestOkToast);
            } catch (err) {
              showToast(err instanceof Error ? err.message : ao.notTestFailErr);
            }
          }}
          className="px-3.5 py-1.5 rounded-xl border text-xs font-medium cursor-pointer inline-flex items-center gap-1.5"
          style={{
            borderColor: 'var(--accent)',
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent)',
          }}
        >
          {testing ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5" />
          )}
          {ao.notTestBtn}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        <div>
          <div className="block font-semibold mb-1">{ao.notTgTokenLabel}</div>
          <input
            aria-label={ao.notTgTokenLabel}
            type="password"
            value={tgToken}
            onChange={(e) => setTgToken(e.target.value)}
            placeholder={
              notifyConfig?.tg_has_token
                ? fmt(ao.notTgTokenMaskedPh, { masked: notifyConfig.tg_token_masked })
                : ao.notTgTokenEmptyPh
            }
            className="acct-input font-mono-num"
          />
        </div>
        <div>
          <div className="block font-semibold mb-1">{ao.notTgChatLabel}</div>
          <input
            aria-label={ao.notTgChatLabel}
            type="text"
            value={tgChatId}
            onChange={(e) => setTgChatId(e.target.value)}
            placeholder={ao.notTgChatPh}
            className="acct-input font-mono-num"
          />
        </div>
        <div>
          <div className="block font-semibold mb-1">{ao.notWebhookLabel}</div>
          <input
            aria-label={ao.notWebhookLabel}
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="https://your-server.com/webhook/accthub"
            className="acct-input font-mono-num"
          />
        </div>
        <div>
          <div className="block font-semibold mb-1">{ao.notThresholdLabel}</div>
          <input
            aria-label={ao.notThresholdLabel}
            type="number"
            min={0}
            max={999}
            value={threshold}
            onChange={(e) => setThreshold(e.target.value)}
            onBlur={() => {
              const parsed = Number(threshold);
              if (threshold.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
                setThreshold('3');
              }
            }}
            className="acct-input font-mono-num"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-xs">
        {[
          { id: 'new_order', label: ao.notEvNewOrder },
          { id: 'new_ticket', label: ao.notEvNewTicket },
          { id: 'low_stock', label: ao.notEvLowStock },
          { id: 'withdrawal', label: ao.notEvWithdrawal },
          { id: 'restock', label: ao.notEvRestock },
          { id: 'upstream_alert', label: ao.notEvUpstreamAlert },
        ].map((ev) => (
          <label key={ev.id} className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={events.includes(ev.id)} onChange={() => toggleEvent(ev.id)} />
            <span>{ev.label}</span>
          </label>
        ))}
      </div>

      <button
        type="submit"
        disabled={saving}
        className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer"
        style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
      >
        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
        {ao.notSaveBtn}
      </button>
    </form>
  );
}
