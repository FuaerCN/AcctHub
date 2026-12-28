/**
 * 分站工作台 Tab 8：对接 B2B API 密钥、发卡网标准参数、实时联调与 IP 白名单
 */

import { Check, Copy, Loader2, Play, RefreshCw, Save, Shield, Terminal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { discountDisplay } from '../../../shared/domain/money';
import { openConfirm } from '../../components/ConfirmDialog';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import {
  useAgentRotateKeyMutation,
  useAgentUpdateIpWhitelistMutation,
  useTestResellerApiMutation,
} from '../../queries/agent.queries';
import type { AgentInfo } from '../../types';

interface AgentApiTabProps {
  agent: AgentInfo;
  myDiscountFloor: number;
  apiBaseOrigin: string;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}

export function AgentApiTab({ agent, myDiscountFloor, apiBaseOrigin, onToast, onError }: AgentApiTabProps) {
  const ag = useAgentI18n();
  const aa = useAdminAgentsI18n();
  const rotateKeyMutation = useAgentRotateKeyMutation();
  const updateWhitelistMutation = useAgentUpdateIpWhitelistMutation();
  const testResellerMutation = useTestResellerApiMutation();
  const [currentKey, setCurrentKey] = useState(agent.api_key);
  const [copiedKey, setCopiedKey] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const [apiOutput, setApiOutput] = useState('');
  const [ipWhitelist, setIpWhitelist] = useState(agent.api_ip_whitelist || '');
  const rotatingKey = rotateKeyMutation.isPending;
  const savingWhitelist = updateWhitelistMutation.isPending;
  const apiTesting = testResellerMutation.isPending;

  useEffect(() => {
    setIpWhitelist(agent.api_ip_whitelist || '');
  }, [agent.api_ip_whitelist]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleRotateKey = async () => {
    if (rotatingKey) return;
    const ok = await openConfirm({
      title: ag.apiRotateTitle,
      description: ag.apiRotateDesc,
      confirmLabel: ag.apiRotateConfirm,
      tone: 'danger',
    });
    if (!ok) return;
    onError('');
    try {
      const generated = await rotateKeyMutation.mutateAsync();
      setCurrentKey(generated.api_key);
      rotateKeyMutation.reset();
      onToast(ag.apiRotatedToast);
    } catch (err) {
      onError(err instanceof Error ? err.message : aa.domActionFailErr);
    }
  };

  const runLiveTest = async (endpoint: '/balance' | '/products') => {
    if (!currentKey || apiTesting) return;
    try {
      const data = await testResellerMutation.mutateAsync({ apiKey: currentKey, endpoint });
      setApiOutput(JSON.stringify(data, null, 2));
    } catch (err) {
      setApiOutput(JSON.stringify({ error: err instanceof Error ? err.message : 'Request failed' }, null, 2));
    }
  };

  return (
    <div className="space-y-5">
      <div className="paper-card rounded-2xl p-6 space-y-5">
        <div
          className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <h2 className="font-editorial text-xl font-semibold">{ag.apiTitle}</h2>
            <p className="text-xs mt-1" style={{ color: 'var(--ink-muted)' }}>
              {ag.apiDescPart1}{' '}
              {fmt(ag.apiDescPart2, {
                ...discountDisplay(myDiscountFloor),
              })}
            </p>
          </div>
          <Link
            to="/docs"
            className="text-xs font-medium underline underline-offset-2"
            style={{ color: 'var(--accent)' }}
          >
            {ag.apiViewDocsBtn}
          </Link>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex-1 min-w-0 basis-full sm:basis-[240px] px-4 py-2.5 rounded-xl border font-mono-num text-xs truncate"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {currentKey}
          </div>
          <button
            type="button"
            disabled={!currentKey}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(currentKey);
                setCopiedKey(true);
                if (copyTimerRef.current !== null) {
                  window.clearTimeout(copyTimerRef.current);
                }
                copyTimerRef.current = window.setTimeout(() => setCopiedKey(false), 1800);
              } catch {
                onError(aa.domActionFailErr);
              }
            }}
            className="px-4 py-2.5 rounded-xl border text-xs font-medium cursor-pointer inline-flex items-center gap-1.5"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            {copiedKey ? (
              <Check className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            {copiedKey ? ag.apiKeyCopied : ag.apiCopyKey}
          </button>
          <button
            type="button"
            disabled={rotatingKey}
            onClick={() => void handleRotateKey()}
            className="px-4 py-2.5 rounded-xl border text-xs font-medium cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rotatingKey ? 'animate-spin' : ''}`} />
            {ag.apiRotateBtn}
          </button>
        </div>

        <div
          className="p-4 rounded-xl border space-y-2 text-xs"
          style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="font-semibold flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
            {ag.apiParamsHeading}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono-num text-[11.5px] [overflow-wrap:anywhere]">
            <div>
              {ag.apiCatalogEndpoint}
              <span style={{ color: 'var(--accent)' }}>{apiBaseOrigin}/api/reseller/v1/products</span>
            </div>
            <div>
              {ag.apiPurchaseEndpoint}
              <span style={{ color: 'var(--accent)' }}>{apiBaseOrigin}/api/reseller/v1/orders</span>
            </div>
            <div>{ag.apiAuthHint}</div>
            <div>
              {ag.apiBalanceEndpoint}
              <span style={{ color: 'var(--accent)' }}>{apiBaseOrigin}/api/reseller/v1/balance</span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={apiTesting}
            onClick={() => void runLiveTest('/balance')}
            className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            <Play className="w-3.5 h-3.5" />
            {ag.apiTestBalanceBtn}
          </button>
          <button
            type="button"
            disabled={apiTesting}
            onClick={() => void runLiveTest('/products')}
            className="px-4 py-2 rounded-xl border text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            <Play className="w-3.5 h-3.5" />
            {ag.apiTestCatalogBtn}
          </button>
        </div>

        {apiOutput && (
          <pre
            className="p-4 rounded-xl border font-mono-num text-[11px] max-h-72 overflow-auto"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {apiOutput}
          </pre>
        )}
      </div>

      <div className="paper-card rounded-2xl p-6 space-y-3">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <h3 className="font-editorial text-lg font-semibold">{ag.apiWhitelistTitle}</h3>
        </div>
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          {ag.apiWhitelistDesc}
        </p>
        <textarea
          rows={3}
          value={ipWhitelist}
          onChange={(e) => setIpWhitelist(e.target.value)}
          aria-label={ag.apiWhitelistTitle}
          placeholder={ag.apiWhitelistPlaceholder}
          className="acct-input font-mono-num text-xs"
        />
        <button
          type="button"
          disabled={savingWhitelist}
          onClick={async () => {
            if (savingWhitelist) return;
            onError('');
            try {
              const res = await updateWhitelistMutation.mutateAsync(ipWhitelist);
              setIpWhitelist(res.api_ip_whitelist);
              onToast(
                res.count > 0
                  ? fmt(ag.apiWhitelistSavedToast, { count: res.count })
                  : ag.apiWhitelistClearedToast
              );
            } catch (err) {
              onError(err instanceof Error ? err.message : ag.apiWhitelistFailErr);
            }
          }}
          className="px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          {savingWhitelist ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Save className="w-3.5 h-3.5" />
          )}
          {ag.apiSaveWhitelistBtn}
        </button>
      </div>
    </div>
  );
}
