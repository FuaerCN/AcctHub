/**
 * 总控后台：已签约代理分站单列表格（支持低调中性样式权限覆写、等级调档与启停）
 */

import { Check, ExternalLink, Loader2 } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { discountDisplay } from '../../../shared/domain/money';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useSaasI18n } from '../../i18n/namespaces/saas';
import { useShopCopy } from '../../i18n/shop';
import { useUpdateAdminAgentMutation } from '../../queries/admin.queries';
import type { AdminAgentRow, AdminAgentTierRow } from './admin.types';

interface AdminAgentsListTableProps {
  agents: AdminAgentRow[];
  agentTiers: AdminAgentTierRow[];
  ownPayGlobalOn: boolean;
  privateGlobalOn: boolean;
  showToast: (msg: string) => void;
}

const AGENTS_PAGE_SIZE = 50;

export const AdminAgentsListTable = memo(function AdminAgentsListTable({
  agents,
  agentTiers,
  ownPayGlobalOn,
  privateGlobalOn,
  showToast,
}: AdminAgentsListTableProps) {
  const aa = useAdminAgentsI18n();
  const ss = useSaasI18n();
  const copy = useShopCopy();
  const updateAgentMutation = useUpdateAdminAgentMutation();
  const [agentRates, setAgentRates] = useState<
    Record<number, { levels: string; limit: string; tier_id: number }>
  >({});
  const [savingAgentId, setSavingAgentId] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(AGENTS_PAGE_SIZE);
  const visibleAgents = useMemo(() => agents.slice(0, visibleCount), [agents, visibleCount]);
  const [savedAgentIds, setSavedAgentIds] = useState<Record<number, boolean>>({});
  const savedTimersRef = useRef<Record<number, number>>({});

  useEffect(() => {
    return () => {
      for (const id of Object.values(savedTimersRef.current)) {
        window.clearTimeout(id);
      }
      savedTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    const next: Record<number, { levels: string; limit: string; tier_id: number }> = {};
    for (const a of agents) {
      next[a.id] = {
        levels: String(a.extraLevels),
        limit: String(a.shopLimit),
        tier_id: a.tier_id || agentTiers[0]?.id || 1,
      };
    }
    setAgentRates(next);
  }, [agents, agentTiers]);

  const markAgentSaved = (id: number) => {
    setSavedAgentIds((p) => ({ ...p, [id]: true }));
    if (savedTimersRef.current[id]) window.clearTimeout(savedTimersRef.current[id]);
    savedTimersRef.current[id] = window.setTimeout(() => {
      setSavedAgentIds((p) => ({ ...p, [id]: false }));
      delete savedTimersRef.current[id];
    }, 1800);
  };

  const handleAgentPatch = async (agentId: number, patch: Record<string, unknown>, toastMsg: string) => {
    if (savingAgentId !== null) return;
    setSavingAgentId(agentId);
    try {
      await updateAgentMutation.mutateAsync({ id: agentId, payload: patch });
      showToast(toastMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      setSavingAgentId(null);
    }
  };

  return (
    <div className="paper-card rounded-2xl p-6 space-y-4">
      <h2 className="font-editorial text-xl font-semibold">{aa.agentsSectionTitle}</h2>

      <div className="overflow-x-auto">
        <table className="w-full text-xs text-left">
          <thead>
            <tr
              className="border-b whitespace-nowrap"
              style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
            >
              <th className="py-2 pr-4">{aa.agentsColBrand}</th>
              <th className="py-2 pr-4">{copy.used}</th>
              <th className="py-2 pr-4">{aa.agentsColCapabilities}</th>
              <th className="py-2 pr-4">{aa.agentsColTier}</th>
              <th className="py-2 pr-4">{aa.agentsColFee}</th>
              <th className="py-2 pr-4">{aa.agentsColRevenue}</th>
              <th className="py-2 text-right">{aa.agentsColActions}</th>
            </tr>
          </thead>
          <tbody>
            {visibleAgents.map((a) => {
              const persistedTierId = a.tier_id || agentTiers[0]?.id || 1;
              const rate = agentRates[a.id] || {
                levels: String(a.extraLevels),
                limit: String(a.shopLimit),
                tier_id: persistedTierId,
              };
              const activeTierObj = agentTiers.find((t) => t.id === persistedTierId);
              const tierChanged = rate.tier_id !== persistedTierId;
              const limitChanged = Number(rate.limit) !== a.shopLimit;
              const valid =
                /^([0-9]{1,2}|100)$/.test(rate.limit) && /^([0-9]|[12][0-9]|3[01])$/.test(rate.levels);
              const depthChanged = Number(rate.levels) !== a.extraLevels;
              const isDirty = tierChanged || limitChanged || depthChanged || !valid;
              const isSaving = savingAgentId === a.id;
              const isJustSaved = Boolean(savedAgentIds[a.id]) && !isDirty;
              const privVal =
                a.allow_private_products_override === 1
                  ? '1'
                  : a.allow_private_products_override === 0
                    ? '0'
                    : 'inherit';
              const ownPayVal =
                a.allow_own_payment_override === 1
                  ? '1'
                  : a.allow_own_payment_override === 0
                    ? '0'
                    : 'inherit';

              return (
                <tr
                  key={a.id}
                  className="border-b last:border-b-0 align-middle"
                  style={{
                    borderColor: 'var(--border-color)',
                    backgroundColor: isDirty
                      ? 'color-mix(in srgb, var(--accent-soft) 28%, transparent)'
                      : undefined,
                  }}
                >
                  <td className="py-3 pr-4">
                    <div className="font-semibold flex items-center gap-1.5 whitespace-nowrap">
                      <span
                        className="text-[10px] font-mono-num px-1.5 py-0.5 rounded shrink-0"
                        style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
                      >
                        {fmt(aa.agentsDepthBadge, { depth: a.depth || 1 })}
                      </span>
                      <span>{a.brand_name}</span>
                    </div>
                    <div
                      className="text-[11px] mt-0.5 whitespace-nowrap"
                      style={{ color: 'var(--ink-muted)' }}
                    >
                      {a.owner_email}
                      {a.parent_slug
                        ? fmt(aa.agentsParentSlug, { slug: a.parent_slug })
                        : aa.agentsDirectRoot}
                      {Number(a.downline_count || 0) > 0
                        ? fmt(aa.agentsDownlineCount, { count: Number(a.downline_count) })
                        : ''}
                    </div>
                  </td>

                  <td className="py-3 pr-4 whitespace-nowrap">
                    <div className="space-y-2">
                      <label className="inline-flex items-center gap-2 text-xs" title={copy.quotaHint}>
                        <span style={{ color: 'var(--ink-muted)' }}>{copy.quota}</span>
                        <span className="font-mono-num">{a.shopsUsed} /</span>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          required
                          step={1}
                          value={rate.limit}
                          disabled={isSaving}
                          aria-invalid={!valid}
                          aria-label={`${copy.quota} · ${a.owner_email}`}
                          onChange={(event) => {
                            const limit = event.currentTarget.value;
                            setAgentRates((prev) => ({ ...prev, [a.id]: { ...rate, limit } }));
                          }}
                          className="acct-input py-1 px-2 w-20 text-xs font-mono-num"
                          style={{
                            borderColor: !valid
                              ? 'var(--danger)'
                              : limitChanged
                                ? 'var(--accent)'
                                : undefined,
                          }}
                        />
                      </label>
                      <label className="flex items-center gap-2 text-xs" title={copy.levelHint}>
                        <span style={{ color: 'var(--ink-muted)' }}>{copy.levels}</span>
                        <input
                          className="acct-input py-1 px-2 w-20 text-xs font-mono-num"
                          type="number"
                          min={0}
                          max={31}
                          step={1}
                          required
                          value={rate.levels}
                          disabled={isSaving}
                          aria-invalid={!valid}
                          onChange={(e) => {
                            const levels = e.currentTarget.value;
                            setAgentRates((prev) => ({ ...prev, [a.id]: { ...rate, levels } }));
                          }}
                        />
                      </label>
                      {depthChanged && (
                        <p
                          className="text-[11px] whitespace-normal max-w-52"
                          style={{ color: 'var(--ink-muted)' }}
                        >
                          {copy.levelHint}
                        </p>
                      )}
                      {(!valid || limitChanged) && (
                        <p
                          className="text-[11px] whitespace-normal max-w-52"
                          style={{ color: valid ? 'var(--ink-muted)' : 'var(--danger)' }}
                        >
                          {copy.quotaHint}
                        </p>
                      )}
                      {a.shops.length > 0 && (
                        <details>
                          <summary className="cursor-pointer text-xs" style={{ color: 'var(--accent)' }}>
                            {copy.used} · {a.shops.length}
                          </summary>
                          <ul className="space-y-2 mt-2 max-h-52 overflow-y-auto max-w-56">
                            {a.shops.map((shop) => (
                              <li key={shop.slug} className="whitespace-normal break-all">
                                {shop.url ? (
                                  <a
                                    href={shop.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 underline"
                                    style={{ color: 'var(--accent)' }}
                                  >
                                    @{shop.slug}
                                    <ExternalLink className="w-3 h-3 shrink-0" />
                                  </a>
                                ) : (
                                  <span>@{shop.slug}</span>
                                )}
                                <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                                  {shop.domains.join(' · ') || aa.domUnbound}
                                </p>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  </td>

                  {/* 低调中性样式单列权限覆写：全局关闭时禁用置灰，避免 UI 跳动 */}
                  <td className="py-3 pr-4 whitespace-nowrap">
                    <div className="flex flex-col gap-1.5">
                      <label
                        className={`inline-flex items-center gap-1.5 text-[11px] ${ownPayGlobalOn ? '' : 'opacity-45'}`}
                        title={!ownPayGlobalOn ? ss.globalDisabledTag : undefined}
                      >
                        <span className="w-[70px] shrink-0" style={{ color: 'var(--ink-muted)' }}>
                          {ss.tierAllowOwnPayLabel}
                        </span>
                        <select
                          aria-label={ss.tierAllowOwnPayLabel}
                          disabled={!ownPayGlobalOn || isSaving}
                          value={ownPayGlobalOn ? ownPayVal : '0'}
                          onChange={(e) => {
                            const v = e.target.value;
                            const nextOwnPay = v === 'inherit' ? null : Number(v);
                            void handleAgentPatch(
                              a.id,
                              {
                                allow_own_payment_override: nextOwnPay,
                              },
                              aa.agentsStatusUpdatedToast
                            );
                          }}
                          className="rounded-lg border px-2 py-0.5 text-[11px] outline-none disabled:cursor-not-allowed"
                          style={{
                            borderColor: 'var(--border-color)',
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--ink-secondary)',
                          }}
                        >
                          {!ownPayGlobalOn ? (
                            <option value="0">{ss.globalDisabledTag}</option>
                          ) : (
                            <>
                              <option value="inherit">{ss.agentOverrideInherit}</option>
                              <option value="1">{ss.agentOverrideForceOn}</option>
                              <option value="0">{ss.agentOverrideForceOff}</option>
                            </>
                          )}
                        </select>
                      </label>

                      <label
                        className={`inline-flex items-center gap-1.5 text-[11px] ${privateGlobalOn ? '' : 'opacity-45'}`}
                        title={!privateGlobalOn ? ss.globalDisabledTag : undefined}
                      >
                        <span className="w-[70px] shrink-0" style={{ color: 'var(--ink-muted)' }}>
                          {ss.tierAllowPrivateLabel}
                        </span>
                        <select
                          aria-label={ss.tierAllowPrivateLabel}
                          disabled={!privateGlobalOn || isSaving}
                          value={privateGlobalOn ? privVal : '0'}
                          onChange={(e) => {
                            const v = e.target.value;
                            const nextPriv = v === 'inherit' ? null : Number(v);
                            void handleAgentPatch(
                              a.id,
                              {
                                allow_private_products_override: nextPriv,
                              },
                              aa.agentsStatusUpdatedToast
                            );
                          }}
                          className="rounded-lg border px-2 py-0.5 text-[11px] outline-none disabled:cursor-not-allowed"
                          style={{
                            borderColor: 'var(--border-color)',
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--ink-secondary)',
                          }}
                        >
                          {!privateGlobalOn ? (
                            <option value="0">{ss.globalDisabledTag}</option>
                          ) : (
                            <>
                              <option value="inherit">{ss.agentOverrideInherit}</option>
                              <option value="1">{ss.agentOverrideForceOn}</option>
                              <option value="0">{ss.agentOverrideForceOff}</option>
                            </>
                          )}
                        </select>
                      </label>
                    </div>
                  </td>

                  <td className="py-3 pr-4 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label={aa.agentsColTier}
                        value={rate.tier_id}
                        onChange={(e) =>
                          setAgentRates((prev) => ({
                            ...prev,
                            [a.id]: { ...rate, tier_id: Number(e.target.value) },
                          }))
                        }
                        className="acct-input py-1 px-2 w-40 text-xs"
                        style={{ borderColor: tierChanged ? 'var(--accent)' : undefined }}
                      >
                        {agentTiers.map((t) => (
                          <option key={t.id} value={t.id}>
                            {fmt(aa.agentsTierOpt, { name: t.name, ...discountDisplay(t.discount_rate) })}
                          </option>
                        ))}
                      </select>
                      {activeTierObj && (
                        <span
                          className="text-[10.5px] font-mono-num px-2 py-0.5 rounded-full"
                          style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                          title={aa.agentsTierActiveTitle}
                        >
                          {fmt(aa.agentsTierActiveBadge, { ...discountDisplay(activeTierObj.discount_rate) })}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="py-3 pr-4 font-mono-num font-semibold whitespace-nowrap">
                    ¥{Number(a.total_recharged || 0).toFixed(0)}
                  </td>

                  <td className="py-3 pr-4 font-mono-num whitespace-nowrap">
                    ¥{a.total_revenue} /{' '}
                    <span className="font-semibold" style={{ color: 'var(--success)' }}>
                      ¥{a.total_commission}
                    </span>
                  </td>

                  <td className="py-3 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={savingAgentId !== null || !isDirty || !valid}
                        onClick={async () => {
                          if (!isDirty || !valid) return;
                          setSavingAgentId(a.id);
                          try {
                            await updateAgentMutation.mutateAsync({
                              id: a.id,
                              payload: {
                                ...(tierChanged && { tier_id: rate.tier_id }),
                                ...(depthChanged && { extra_levels: Number(rate.levels) }),
                                ...(limitChanged && { shop_limit: Number(rate.limit) }),
                              },
                            });
                            markAgentSaved(a.id);
                            showToast(
                              limitChanged || depthChanged
                                ? aa.agentsStatusUpdatedToast
                                : fmt(aa.agentsTierSavedToast, { brand: a.brand_name })
                            );
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : aa.agentsTierSaveFailErr);
                          } finally {
                            setSavingAgentId(null);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer disabled:cursor-default"
                        style={{
                          backgroundColor: isJustSaved
                            ? 'var(--success-soft)'
                            : isDirty
                              ? 'var(--accent)'
                              : 'var(--bg-subtle)',
                          color: isJustSaved ? 'var(--success)' : isDirty ? '#FAF9F5' : 'var(--ink-muted)',
                        }}
                      >
                        {isSaving ? (
                          <>
                            <Loader2 className="w-3 h-3 animate-spin" />
                            {aa.tierBtnSaving}
                          </>
                        ) : isJustSaved ? (
                          <>
                            <Check className="w-3 h-3" />
                            {aa.tierBtnSaved}
                          </>
                        ) : isDirty ? (
                          aa.tierBtnSaveChanges
                        ) : (
                          aa.agentsBtnSynced
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() =>
                          void handleAgentPatch(
                            a.id,
                            { status: a.status === 'active' ? 'suspended' : 'active' },
                            aa.agentsStatusUpdatedToast
                          )
                        }
                        className="px-2.5 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-50"
                        style={{
                          backgroundColor:
                            a.status === 'active' ? 'var(--success-soft)' : 'var(--danger-soft)',
                          color: a.status === 'active' ? 'var(--success)' : 'var(--danger)',
                        }}
                      >
                        {a.status === 'active' ? aa.agentsStatusActive : aa.agentsStatusSuspended}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {agents.length > visibleCount && (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            onClick={() => setVisibleCount((prev) => prev + AGENTS_PAGE_SIZE)}
            className="px-4 py-1.5 rounded-xl border text-xs font-medium cursor-pointer font-mono-num"
            style={{ borderColor: 'var(--border-color)', color: 'var(--ink-secondary)' }}
          >
            +{Math.min(AGENTS_PAGE_SIZE, agents.length - visibleCount)} ({visibleCount}/{agents.length})
          </button>
        </div>
      )}
    </div>
  );
});
