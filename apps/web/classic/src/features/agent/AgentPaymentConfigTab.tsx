/**
 * 分站自有收款渠道配置面板（仅在总控授权 allow_own_payment 开启时展示）
 */

import { AlertTriangle, ArrowRight, CreditCard, Loader2, Save } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useSaasI18n } from '../../i18n/namespaces/saas';
import {
  useAgentPaymentPluginsQuery,
  useUpdateAgentOwnPaymentPluginMutation,
} from '../../queries/agent-ops.queries';

type PluginFieldSpec = { key: string; label: string; secret?: boolean; placeholder?: string };
type SaasDict = ReturnType<typeof useSaasI18n>;

function getPluginFields(ss: SaasDict): Record<string, PluginFieldSpec[]> {
  return {
    epay: [
      { key: 'api_url', label: ss.payFieldApiUrl, placeholder: 'https://pay.example.com' },
      { key: 'pid', label: ss.payFieldMerchantPid, placeholder: '10001' },
      { key: 'key', label: ss.payFieldMerchantKey, secret: true },
      { key: 'fee_rate_pct', label: ss.payFieldFeeRatePct, placeholder: '0' },
    ],
    alipay_f2f: [
      { key: 'app_id', label: ss.payFieldAlipayAppId },
      { key: 'private_key', label: ss.payFieldAlipayPrivateKey, secret: true },
      { key: 'alipay_public_key', label: ss.payFieldAlipayPublicKey, secret: true },
      { key: 'fee_rate_pct', label: ss.payFieldFeeRatePct, placeholder: '0' },
    ],
    stripe: [
      { key: 'publishable_key', label: ss.payFieldStripePubKey },
      { key: 'secret_key', label: ss.payFieldStripeSecretKey, secret: true },
      { key: 'webhook_secret', label: ss.payFieldStripeWebhookSecret, secret: true },
      { key: 'currency', label: ss.payFieldStripeCurrency, placeholder: 'usd' },
      { key: 'fee_rate_pct', label: ss.payFieldFeeRatePct, placeholder: '0' },
    ],
    usdt_trc20: [
      { key: 'wallet_address', label: ss.payFieldUsdtWallet },
      { key: 'usdt_cny_rate', label: ss.payFieldUsdtRate, placeholder: '7.25' },
      { key: 'trongrid_api_key', label: ss.payFieldTronGridKey, secret: true },
      { key: 'fee_rate_pct', label: ss.payFieldFeeRatePct, placeholder: '0' },
    ],
  };
}

export function AgentPaymentConfigTab({
  allowPrivateProducts = false,
  onGoPrivateCatalog,
  onToast,
  onError,
}: {
  allowPrivateProducts?: boolean;
  onGoPrivateCatalog?: () => void;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const ss = useSaasI18n();
  const aa = useAdminAgentsI18n();
  const pluginsQuery = useAgentPaymentPluginsQuery(true);
  const updatePluginMutation = useUpdateAgentOwnPaymentPluginMutation();
  const plugins = pluginsQuery.data?.plugins ?? [];
  const loading = pluginsQuery.isPending;
  const pluginFieldsMap = useMemo(() => getPluginFields(ss), [ss]);
  const [drafts, setDrafts] = useState<Record<string, { enabled: boolean; config: Record<string, string> }>>(
    {}
  );
  const [savingId, setSavingId] = useState<string | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!pluginsQuery.error) return;
    onErrorRef.current(
      pluginsQuery.error instanceof Error ? pluginsQuery.error.message : aa.domActionFailErr
    );
  }, [aa.domActionFailErr, pluginsQuery.error]);

  useEffect(() => {
    const list = pluginsQuery.data?.plugins;
    if (!list) return;
    const next: Record<string, { enabled: boolean; config: Record<string, string> }> = {};
    for (const p of list) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(p.config_json || '{}') as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const cfg: Record<string, string> = {};
      for (const f of pluginFieldsMap[p.id] || []) {
        cfg[f.key] = f.secret ? '' : String(parsed[f.key] ?? '');
      }
      next[p.id] = { enabled: p.enabled === 1, config: cfg };
    }
    setDrafts(next);
  }, [pluginFieldsMap, pluginsQuery.data?.plugins]);

  const handleSave = async (pluginId: string) => {
    const draft = drafts[pluginId];
    if (!draft || savingId !== null) return;
    setSavingId(pluginId);
    try {
      await updatePluginMutation.mutateAsync({
        id: pluginId,
        payload: {
          enabled: draft.enabled,
          config: draft.config,
        },
      });
      onToast(ss.payOwnSavedToast);
    } catch (err) {
      onError(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      setSavingId(null);
    }
  };

  if (loading) {
    return (
      <div className="py-16 flex justify-center">
        <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="paper-card rounded-2xl p-6 space-y-3">
        <div className="flex items-center gap-2">
          <CreditCard className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <h2 className="font-editorial text-xl font-semibold">{ss.payOwnTitle}</h2>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
          {ss.payOwnDesc}
        </p>
        <div
          className="p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-xs"
          style={{
            borderColor: 'var(--warning)',
            backgroundColor: 'var(--warning-soft)',
            color: 'var(--warning)',
          }}
        >
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{allowPrivateProducts ? ss.payOwnBalanceWarn : ss.payOwnNeedPrivateHint}</span>
          </div>
          {allowPrivateProducts && onGoPrivateCatalog && (
            <button
              type="button"
              onClick={onGoPrivateCatalog}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer shrink-0"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              <span>{ss.payOwnGoPrivateBtn}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {plugins.map((p) => {
          const draft = drafts[p.id] || { enabled: false, config: {} };
          const fields = pluginFieldsMap[p.id] || [];
          const saving = savingId === p.id;
          return (
            <div key={p.id} className="paper-card rounded-2xl p-5 space-y-3.5 text-xs">
              <div
                className="flex items-center justify-between gap-2 pb-2.5 border-b"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <div>
                  <div className="font-semibold text-sm">{p.name}</div>
                  <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                    {p.description}
                  </div>
                </div>
                <label className="inline-flex items-center gap-1.5 font-medium cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [p.id]: { ...draft, enabled: e.target.checked },
                      }))
                    }
                  />
                  {ss.payOwnEnabledLabel}
                </label>
              </div>

              <div className="space-y-2.5">
                {fields.map((f) => (
                  <div key={f.key}>
                    <div className="block text-[11px] font-medium mb-1" style={{ color: 'var(--ink-muted)' }}>
                      {f.label}
                      {f.secret && p.secrets_configured?.[f.key] ? ` ${ss.paySecretConfiguredTag}` : ''}
                    </div>
                    <input
                      aria-label={f.label}
                      type={f.secret ? 'password' : 'text'}
                      value={draft.config[f.key] || ''}
                      onChange={(e) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [p.id]: {
                            ...draft,
                            config: { ...draft.config, [f.key]: e.target.value },
                          },
                        }))
                      }
                      placeholder={
                        f.secret && p.secrets_configured?.[f.key] ? ss.paySecretKeepPh : f.placeholder || ''
                      }
                      className="acct-input font-mono-num text-xs"
                    />
                  </div>
                ))}
              </div>

              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(p.id)}
                className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                {ss.payOwnSaveBtn}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
