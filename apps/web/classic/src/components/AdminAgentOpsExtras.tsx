import { Banknote, CheckCircle2, Globe, Loader2, Save, Shield, XCircle } from 'lucide-react';
import type React from 'react';
import { useEffect, useState } from 'react';
import { fmt, useI18n } from '../i18n';
import { useAdminAgentsI18n } from '../i18n/namespaces/admin-agents';
import {
  useReviewAdminWithdrawalMutation,
  useUpdateAdminSaasConfigMutation,
} from '../queries/admin-ops.queries';
import type { AgentWithdrawalRecord } from '../types';
import { openConfirm } from './ConfirmDialog';

export interface SaasConfigState {
  neutral_base_domain: string;
  saas_cname_target: string;
  cf_saas_zone_id: string;
  cf_saas_has_token: boolean;
  cf_saas_token_masked: string;
  agent_signup_platform_fee_pct: number;
  agent_withdrawal_fee_pct?: number;
}

interface Props {
  saasConfig?: SaasConfigState;
  withdrawals: AgentWithdrawalRecord[];
  section?: 'all' | 'saas' | 'withdrawals';
  showToast: (msg: string) => void;
}

export function AdminAgentOpsExtras({ saasConfig, withdrawals, section = 'all', showToast }: Props) {
  const aa = useAdminAgentsI18n();
  const { locale } = useI18n();
  const wd = {
    'zh-CN': [
      '审核通过',
      '核准此提现申请，付款仍需单独确认。',
      '待打款',
      '实际打款流水号',
      '提交网关打款',
      '请刷新核对网关结果',
      '人工打款',
      '网关打款',
      '待审核',
    ],
    'zh-TW': [
      '審核通過',
      '核准此提領申請，付款仍須另行確認。',
      '待付款',
      '實際付款流水號',
      '提交閘道付款',
      '請重新整理核對閘道結果',
      '人工付款',
      '閘道付款',
      '待審核',
    ],
    en: [
      'Approve',
      'Approve this request. Payment requires a separate confirmation.',
      'Approved',
      'Payment reference',
      'Send payout',
      'Refresh to check the gateway result',
      'Manual payout',
      'Gateway payout',
      'Pending review',
    ],
    ja: [
      '承認',
      '出金を承認します。送金は別途確認が必要です。',
      '送金待ち',
      '実際の送金番号',
      '送金を実行',
      '再読み込みして送金結果を確認してください',
      '手動送金',
      'ゲートウェイ送金',
      '審査待ち',
    ],
    ko: [
      '승인',
      '출금을 승인합니다. 지급은 별도 확인이 필요합니다.',
      '지급 대기',
      '실제 지급 번호',
      '지급 요청',
      '새로 고침하여 지급 상태를 확인하세요',
      '수동 지급',
      '게이트웨이 지급',
      '심사 대기',
    ],
  }[locale];
  const [references, setReferences] = useState<Record<number, string>>({});
  const updateSaasMutation = useUpdateAdminSaasConfigMutation();
  const reviewWithdrawalMutation = useReviewAdminWithdrawalMutation();
  const [neutralDomain, setNeutralDomain] = useState(saasConfig?.neutral_base_domain || '');
  const [cnameTarget, setCnameTarget] = useState(saasConfig?.saas_cname_target || '');
  const [zoneId, setZoneId] = useState(saasConfig?.cf_saas_zone_id || '');
  const [apiToken, setApiToken] = useState('');
  const [feePct, setFeePct] = useState<string>(String(saasConfig?.agent_signup_platform_fee_pct ?? 0));
  const [wdFeePct, setWdFeePct] = useState<string>(String(saasConfig?.agent_withdrawal_fee_pct ?? 0));
  const savingSaas = updateSaasMutation.isPending;
  const [processingWdId, setProcessingWdId] = useState<number | null>(null);

  useEffect(() => {
    if (!saasConfig) return;
    setNeutralDomain(saasConfig.neutral_base_domain || '');
    setCnameTarget(saasConfig.saas_cname_target || '');
    setZoneId(saasConfig.cf_saas_zone_id || '');
    setFeePct(String(saasConfig.agent_signup_platform_fee_pct ?? 0));
    setWdFeePct(String(saasConfig.agent_withdrawal_fee_pct ?? 0));
  }, [
    saasConfig?.neutral_base_domain,
    saasConfig?.saas_cname_target,
    saasConfig?.cf_saas_zone_id,
    saasConfig?.agent_signup_platform_fee_pct,
    saasConfig?.agent_withdrawal_fee_pct,
    saasConfig,
  ]);

  const handleSaveSaas = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingSaas) return;
    try {
      const parsedFeePct = Number(feePct || 0);
      const parsedWdFeePct = Number(wdFeePct || 0);
      await updateSaasMutation.mutateAsync({
        neutral_base_domain: neutralDomain,
        saas_cname_target: cnameTarget,
        cf_saas_zone_id: zoneId,
        cf_saas_api_token: apiToken.trim() || undefined,
        agent_signup_platform_fee_pct: Number.isFinite(parsedFeePct) ? parsedFeePct : 0,
        agent_withdrawal_fee_pct: Number.isFinite(parsedWdFeePct) ? parsedWdFeePct : 0,
      });
      setApiToken('');
      showToast(aa.saasSavedToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.saasSaveFailErr);
    }
  };

  const handleClearCfToken = async () => {
    if (savingSaas) return;
    try {
      await updateSaasMutation.mutateAsync({ clear_cf_token: true });
      showToast(aa.saasTokenClearedToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.saasSaveFailErr);
    }
  };

  const handleReviewWithdrawal = async (
    w: AgentWithdrawalRecord,
    action: 'approved' | 'paid' | 'send' | 'rejected'
  ) => {
    const reference = references[w.id]?.trim();
    if (processingWdId !== null || (action === 'paid' && !reference)) return;
    const label = { approved: wd[0], paid: aa.wdApproveBtn, send: wd[4], rejected: aa.wdRejectBtn }[action];
    const accept = await openConfirm({
      title: label,
      description:
        action === 'approved'
          ? wd[1]
          : action === 'rejected'
            ? fmt(aa.wdRejectConfirmDesc, { amount: w.amount.toFixed(2) })
            : label,
      detail: [w.owner_email, w.account_info, `¥${w.amount.toFixed(2)}`, action === 'paid' ? reference : '']
        .filter(Boolean)
        .join(' · '),
      confirmLabel: label,
      tone: action === 'approved' ? 'accent' : 'danger',
    });
    if (!accept) return;
    setProcessingWdId(w.id);
    try {
      await reviewWithdrawalMutation.mutateAsync({
        withdrawalId: w.id,
        payload: { action, admin_note: action === 'paid' ? reference : undefined },
      });
      showToast(
        { approved: wd[2], paid: aa.wdApprovedToast, rejected: aa.wdRejectedToast, send: wd[5] }[action]
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.wdProcessFailErr);
    } finally {
      setProcessingWdId(null);
    }
  };

  const pendingWithdrawals = withdrawals.filter((w) => w.status === 'pending').length;

  const showSaas = section === 'all' || section === 'saas';
  const showWithdrawals = section === 'all' || section === 'withdrawals';

  return (
    <div className="space-y-6">
      {/* 防溯源域名池 + Cloudflare for SaaS + 平台注册抽成 */}
      {showSaas && (
        <form onSubmit={handleSaveSaas} className="paper-card rounded-2xl p-6 space-y-4">
          <div
            className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <div>
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                <h2 className="font-editorial text-xl font-semibold">{aa.saasTitle}</h2>
              </div>
              <p className="text-xs mt-1" style={{ color: 'var(--ink-muted)' }}>
                {aa.saasSubtitle}
              </p>
            </div>
            <span
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium"
              style={{
                backgroundColor: saasConfig?.cf_saas_has_token ? 'var(--success-soft)' : 'var(--bg-subtle)',
                color: saasConfig?.cf_saas_has_token ? 'var(--success)' : 'var(--ink-muted)',
              }}
            >
              <Shield className="w-3 h-3" />
              {saasConfig?.cf_saas_has_token ? aa.saasReadyBadge : aa.saasManualBadge}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
            <div>
              <div className="block font-semibold mb-1">{aa.saasNeutralLabel}</div>
              <input
                type="text"
                value={neutralDomain}
                onChange={(e) => setNeutralDomain(e.target.value)}
                placeholder={aa.saasNeutralPlaceholder}
                className="acct-input font-mono-num"
                aria-label={aa.saasNeutralLabel}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--ink-muted)' }}>
                {aa.saasNeutralHint}
              </p>
            </div>

            <div>
              <div className="block font-semibold mb-1">{aa.saasCnameLabel}</div>
              <input
                type="text"
                value={cnameTarget}
                onChange={(e) => setCnameTarget(e.target.value)}
                placeholder={aa.saasCnamePlaceholder}
                className="acct-input font-mono-num"
                aria-label={aa.saasCnameLabel}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--ink-muted)' }}>
                {aa.saasCnameHint}
              </p>
            </div>

            <div>
              <div className="block font-semibold mb-1">{aa.saasFeePctLabel}</div>
              <input
                type="number"
                min={0}
                max={80}
                step="1"
                value={feePct}
                onChange={(e) => setFeePct(e.target.value)}
                onBlur={() => {
                  const val = Number(feePct);
                  if (!Number.isFinite(val) || feePct.trim() === '') setFeePct('0');
                }}
                className="acct-input font-mono-num"
                aria-label={aa.saasFeePctLabel}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--ink-muted)' }}>
                {aa.saasFeePctHint}
              </p>
            </div>

            <div>
              <div className="block font-semibold mb-1">{aa.saasWdFeePctLabel}</div>
              <input
                type="number"
                min={0}
                max={30}
                step="0.5"
                value={wdFeePct}
                onChange={(e) => setWdFeePct(e.target.value)}
                onBlur={() => {
                  const val = Number(wdFeePct);
                  if (!Number.isFinite(val) || wdFeePct.trim() === '') setWdFeePct('0');
                }}
                className="acct-input font-mono-num"
                aria-label={aa.saasWdFeePctLabel}
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--ink-muted)' }}>
                {aa.saasWdFeePctHint}
              </p>
            </div>

            <div>
              <div className="block font-semibold mb-1">{aa.saasZoneLabel}</div>
              <input
                type="text"
                value={zoneId}
                onChange={(e) => setZoneId(e.target.value)}
                placeholder={aa.saasZonePlaceholder}
                className="acct-input font-mono-num"
                aria-label={aa.saasZoneLabel}
              />
            </div>

            <div className="md:col-span-2">
              <div className="block font-semibold mb-1">{aa.saasTokenLabel}</div>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  placeholder={
                    saasConfig?.cf_saas_has_token
                      ? fmt(aa.saasTokenPlaceholderMasked, { masked: saasConfig.cf_saas_token_masked })
                      : aa.saasTokenPlaceholderEmpty
                  }
                  className="acct-input font-mono-num flex-1"
                  aria-label={aa.saasTokenLabel}
                />
                {saasConfig?.cf_saas_has_token && (
                  <button
                    type="button"
                    disabled={savingSaas}
                    onClick={() => void handleClearCfToken()}
                    className="px-3 py-2 rounded-xl border text-xs cursor-pointer whitespace-nowrap disabled:opacity-50"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  >
                    {aa.saasClearTokenBtn}
                  </button>
                )}
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={savingSaas}
            className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {savingSaas ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            {aa.saasSaveBtn}
          </button>
        </form>
      )}

      {/* 代理提现审核队列 */}
      {showWithdrawals && (
        <div className="paper-card rounded-2xl p-6 space-y-4">
          <div
            className="flex items-center justify-between gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <div className="flex items-center gap-2">
              <Banknote className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <h2 className="font-editorial text-xl font-semibold">{aa.wdTitle}</h2>
            </div>
            {pendingWithdrawals > 0 && (
              <span
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold font-mono-num"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {fmt(aa.wdPendingCount, { count: pendingWithdrawals })}
              </span>
            )}
          </div>

          {withdrawals.length === 0 ? (
            <p className="text-xs py-6 text-center" style={{ color: 'var(--ink-muted)' }}>
              {aa.wdEmpty}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead>
                  <tr
                    className="border-b"
                    style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
                  >
                    <th className="py-2 pr-4">{aa.wdColStore}</th>
                    <th className="py-2 pr-4">{aa.wdColAmount}</th>
                    <th className="py-2 pr-4">{aa.wdColChannel}</th>
                    <th className="py-2 pr-4">{aa.wdColStatus}</th>
                    <th className="py-2 text-right">{aa.wdColActions}</th>
                  </tr>
                </thead>
                <tbody>
                  {withdrawals.map((w) => (
                    <tr
                      key={w.id}
                      className="border-b last:border-b-0"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      <td className="py-2.5 pr-4">
                        <div className="font-semibold">
                          {w.agent_brand || fmt(aa.wdAgentFallback, { id: w.agent_id })}
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                          {w.agent_slug && `@${w.agent_slug} · `}
                          {w.owner_email}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 font-mono-num">
                        <div className="font-bold text-sm">¥{Number(w.amount).toFixed(2)}</div>
                        {Number(w.fee_amount || 0) > 0 && (
                          <div className="text-[10.5px]" style={{ color: 'var(--ink-muted)' }}>
                            {fmt(aa.wdFeeSubLine, {
                              rate: Number(w.fee_rate || 0),
                              fee: Number(w.fee_amount || 0).toFixed(2),
                              net: Number(w.net_amount ?? w.amount - Number(w.fee_amount || 0)).toFixed(2),
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-4">
                        <div className="font-mono-num">{w.account_info}</div>
                        <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                          {w.channel === 'gateway'
                            ? wd[7]
                            : w.channel === 'manual' || w.status === 'approved'
                              ? wd[6]
                              : '—'}
                          {w.account_name ? ` · ${w.account_name}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 whitespace-nowrap">
                        <span
                          className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                          style={{
                            backgroundColor:
                              w.status === 'paid'
                                ? 'var(--success-soft)'
                                : w.status === 'rejected'
                                  ? 'var(--danger-soft)'
                                  : 'var(--accent-soft)',
                            color:
                              w.status === 'paid'
                                ? 'var(--success)'
                                : w.status === 'rejected'
                                  ? 'var(--danger)'
                                  : 'var(--accent)',
                          }}
                        >
                          {w.status === 'paid'
                            ? aa.wdStatusPaid
                            : w.status === 'rejected'
                              ? aa.wdStatusRejected
                              : w.status === 'approved'
                                ? wd[2]
                                : wd[8]}
                        </span>
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap">
                        {['approved', 'pending'].includes(w.status) && w.admin_note !== 'unknown' ? (
                          <div className="inline-flex items-center gap-1.5">
                            {w.status === 'approved' && w.channel !== 'gateway' && (
                              <input
                                className="acct-input text-xs max-w-40"
                                placeholder={wd[3]}
                                aria-label={wd[3]}
                                maxLength={120}
                                value={references[w.id] ?? ''}
                                onChange={(e) => setReferences({ ...references, [w.id]: e.target.value })}
                              />
                            )}
                            <button
                              type="button"
                              disabled={
                                processingWdId !== null ||
                                (w.status === 'approved' &&
                                  w.channel !== 'gateway' &&
                                  !references[w.id]?.trim())
                              }
                              onClick={() =>
                                void handleReviewWithdrawal(
                                  w,
                                  w.status === 'pending'
                                    ? 'approved'
                                    : w.channel === 'gateway'
                                      ? 'send'
                                      : 'paid'
                                )
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                              style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              {w.status === 'pending'
                                ? wd[0]
                                : w.channel === 'gateway'
                                  ? wd[4]
                                  : aa.wdApproveBtn}
                            </button>
                            <button
                              type="button"
                              disabled={processingWdId === w.id}
                              onClick={() => void handleReviewWithdrawal(w, 'rejected')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
                            >
                              <XCircle className="w-3 h-3" />
                              {aa.wdRejectBtn}
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                            {w.admin_note === 'unknown' ? wd[5] : w.processed_at || aa.wdSettledFallback}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
