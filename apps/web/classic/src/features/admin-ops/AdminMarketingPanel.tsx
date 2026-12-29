/**
 * 总控后台营销工具面板（3 个聚焦 Tab：优惠券 / 余额充值卡密 CDK / 主站推广返佣设置）
 */

import { Check, Copy, Gift, Loader2, Plus, Tag, Ticket, Trash2 } from 'lucide-react';
import type React from 'react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { openConfirm } from '../../components/ConfirmDialog';
import { PaginationBar } from '../../components/ui/PaginationBar';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminCoreI18n } from '../../i18n/namespaces/admin-core';
import { useAdminOpsI18n } from '../../i18n/namespaces/admin-ops';
import { handleRovingTabKeyDown } from '../../lib/uiHelpers';
import {
  useCreateAdminCouponMutation,
  useDeleteAdminCdkMutation,
  useDeleteAdminCouponMutation,
  useGenerateAdminCdksMutation,
  useToggleAdminCouponMutation,
} from '../../queries/admin-ops.queries';
import type { CouponRecord, RechargeCdkRecord } from '../../types';

const loadAffiliateSettingsCard = () =>
  import('./AdminAffiliateSettingsCard').then((m) => ({ default: m.AdminAffiliateSettingsCard }));
const LazyAdminAffiliateSettingsCard = lazy(loadAffiliateSettingsCard);
const MKT_PAGE_SIZE = 25;

type MarketingSubTab = 'coupons' | 'cdks' | 'affiliate';

export function AdminMarketingPanel({
  coupons,
  cdks,
  settingsDraft,
  setSettingsDraft,
  onStorefrontUpdated,
  showToast,
}: {
  coupons: CouponRecord[];
  cdks: RechargeCdkRecord[];
  settingsDraft?: Record<string, string>;
  setSettingsDraft?: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  onStorefrontUpdated?: () => void;
  showToast: (msg: string) => void;
}) {
  const ao = useAdminOpsI18n();
  const ac = useAdminCoreI18n();
  const aa = useAdminAgentsI18n();
  const createCouponMutation = useCreateAdminCouponMutation();
  const toggleCouponMutation = useToggleAdminCouponMutation();
  const deleteCouponMutation = useDeleteAdminCouponMutation();
  const generateCdksMutation = useGenerateAdminCdksMutation();
  const deleteCdkMutation = useDeleteAdminCdkMutation();
  const [subTab, setSubTab] = useState<MarketingSubTab>('coupons');
  const [couponPage, setCouponPage] = useState(1);
  const [cdkPage, setCdkPage] = useState(1);
  const couponTotalPages = Math.max(1, Math.ceil(coupons.length / MKT_PAGE_SIZE));
  const safeCouponPage = Math.min(Math.max(1, couponPage), couponTotalPages);
  const pagedCoupons = useMemo(
    () => coupons.slice((safeCouponPage - 1) * MKT_PAGE_SIZE, safeCouponPage * MKT_PAGE_SIZE),
    [coupons, safeCouponPage]
  );
  const cdkTotalPages = Math.max(1, Math.ceil(cdks.length / MKT_PAGE_SIZE));
  const safeCdkPage = Math.min(Math.max(1, cdkPage), cdkTotalPages);
  const pagedCdks = useMemo(
    () => cdks.slice((safeCdkPage - 1) * MKT_PAGE_SIZE, safeCdkPage * MKT_PAGE_SIZE),
    [cdks, safeCdkPage]
  );

  const [cpnCode, setCpnCode] = useState('');
  const [cpnName, setCpnName] = useState('');
  const [cpnType, setCpnType] = useState<'fixed' | 'percent'>('fixed');
  const [cpnVal, setCpnVal] = useState('10');
  const [cpnMin, setCpnMin] = useState('50');
  const [cpnMax, setCpnMax] = useState('100');
  const creatingCoupon = createCouponMutation.isPending;
  const [busyCouponId, setBusyCouponId] = useState<number | null>(null);

  const [cdkAmt, setCdkAmt] = useState('100');
  const [cdkCount, setCdkCount] = useState('5');
  const [cdkNote, setCdkNote] = useState('');
  const generatingCdk = generateCdksMutation.isPending;
  const [deletingCdkId, setDeletingCdkId] = useState<number | null>(null);
  const [lastBatch, setLastBatch] = useState<string[]>([]);
  const [copiedBatch, setCopiedBatch] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const tabs: Array<{
    id: MarketingSubTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'coupons', label: ac.mktTabCoupons, icon: Tag },
    { id: 'cdks', label: ac.mktTabCdks, icon: Ticket },
    ...(settingsDraft && setSettingsDraft
      ? [{ id: 'affiliate' as const, label: ac.mktTabAffiliate, icon: Gift }]
      : []),
  ];

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label={ac.navMarketingLabel}
        className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl border"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-color)' }}
      >
        {tabs.map((item, idx) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          const prefetchAffiliate = () => {
            if (item.id === 'affiliate') void loadAffiliateSettingsCard();
          };
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onMouseEnter={prefetchAffiliate}
              onFocus={prefetchAffiliate}
              onClick={() => setSubTab(item.id)}
              onKeyDown={(e) =>
                handleRovingTabKeyDown(
                  e,
                  tabs.map((t) => t.id),
                  idx,
                  setSubTab
                )
              }
              className="px-3.5 py-2 rounded-xl text-xs font-medium transition-all cursor-pointer inline-flex items-center gap-1.5"
              style={{
                backgroundColor: active ? 'var(--accent)' : 'transparent',
                color: active ? '#FAF9F5' : 'var(--ink-secondary)',
              }}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1：优惠券 / 满减折扣码 */}
      {subTab === 'coupons' && (
        <div className="paper-card rounded-2xl p-6 space-y-4">
          <div
            className="flex items-center gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <Tag className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h2 className="font-editorial text-xl font-semibold">{ao.mktCouponTitle}</h2>
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (creatingCoupon) return;
              const valNum = Number(cpnVal);
              const minNum = Number(cpnMin || 0);
              const maxNum = Number(cpnMax || 0);
              if (!Number.isFinite(valNum) || valNum <= 0) {
                showToast(aa.domActionFailErr);
                return;
              }
              try {
                const res = await createCouponMutation.mutateAsync({
                  code: cpnCode || undefined,
                  name: cpnName || ao.mktCouponDefaultName,
                  discount_type: cpnType,
                  discount_value: valNum,
                  min_order_amount: Number.isFinite(minNum) && minNum >= 0 ? minNum : 0,
                  max_uses: Number.isFinite(maxNum) && maxNum >= 0 ? maxNum : 0,
                });
                setCpnCode('');
                setCpnName('');
                showToast(fmt(ao.mktCouponCreatedToast, { code: res.code }));
              } catch (err) {
                showToast(err instanceof Error ? err.message : aa.domActionFailErr);
              }
            }}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs"
          >
            <input
              aria-label={ao.mktCodePh}
              value={cpnCode}
              onChange={(e) => setCpnCode(e.target.value.toUpperCase())}
              placeholder={ao.mktCodePh}
              className="acct-input font-mono-num"
            />
            <input
              aria-label={ao.mktNamePh}
              value={cpnName}
              onChange={(e) => setCpnName(e.target.value)}
              placeholder={ao.mktNamePh}
              className="acct-input"
            />
            <select
              aria-label={ao.mktCouponTitle}
              value={cpnType}
              onChange={(e) => setCpnType(e.target.value as 'fixed' | 'percent')}
              className="acct-input"
            >
              <option value="fixed">{ao.mktTypeFixedOpt}</option>
              <option value="percent">{ao.mktTypePercentOpt}</option>
            </select>
            <input
              aria-label={cpnType === 'percent' ? ao.mktValPercentPh : ao.mktValFixedPh}
              type="number"
              min={0.01}
              step="any"
              required
              value={cpnVal}
              onChange={(e) => setCpnVal(e.target.value)}
              placeholder={cpnType === 'percent' ? ao.mktValPercentPh : ao.mktValFixedPh}
              className="acct-input font-mono-num"
            />
            <input
              aria-label={ao.mktMinPh}
              type="number"
              min={0}
              value={cpnMin}
              onChange={(e) => setCpnMin(e.target.value)}
              placeholder={ao.mktMinPh}
              className="acct-input font-mono-num"
            />
            <input
              aria-label={ao.mktMaxPh}
              type="number"
              min={0}
              value={cpnMax}
              onChange={(e) => setCpnMax(e.target.value)}
              placeholder={ao.mktMaxPh}
              className="acct-input font-mono-num"
            />
            <button
              type="submit"
              disabled={creatingCoupon}
              className="sm:col-span-2 lg:col-span-6 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1 disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              <Plus className="w-3.5 h-3.5" />
              {ao.mktCreateCouponBtn}
            </button>
          </form>

          <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
            {pagedCoupons.map((c) => (
              <div
                key={c.id}
                className="p-3 rounded-xl border flex items-center justify-between gap-2 text-xs"
                style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono-num font-bold" style={{ color: 'var(--accent)' }}>
                      {c.code}
                    </span>
                    <span className="font-medium truncate">{c.name}</span>
                  </div>
                  <div className="text-[11px] font-mono-num mt-0.5" style={{ color: 'var(--ink-muted)' }}>
                    {fmt(ao.mktCouponMeta, {
                      discount:
                        c.discount_type === 'percent'
                          ? fmt(ao.mktPercentDesc, { val: c.discount_value })
                          : fmt(ao.mktFixedDesc, { val: c.discount_value }),
                      min: c.min_order_amount,
                      used: c.used_count,
                      max: c.max_uses > 0 ? String(c.max_uses) : '∞',
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={busyCouponId === c.id}
                    onClick={async () => {
                      if (busyCouponId !== null) return;
                      setBusyCouponId(c.id);
                      try {
                        await toggleCouponMutation.mutateAsync({
                          id: c.id,
                          isActive: c.is_active ? 0 : 1,
                        });
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                      } finally {
                        setBusyCouponId(null);
                      }
                    }}
                    className="px-2 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-50"
                    style={{
                      backgroundColor: c.is_active ? 'var(--success-soft)' : 'var(--bg-subtle)',
                      color: c.is_active ? 'var(--success)' : 'var(--ink-muted)',
                    }}
                  >
                    {c.is_active ? ao.mktStatusActive : ao.mktStatusDisabled}
                  </button>
                  <button
                    type="button"
                    disabled={busyCouponId === c.id}
                    aria-label={ao.mktDeleteCouponTitle}
                    onClick={async () => {
                      if (busyCouponId !== null) return;
                      const ok = await openConfirm({
                        title: ao.mktDeleteCouponTitle,
                        description: fmt(ao.mktDeleteCouponDesc, { code: c.code }),
                        confirmLabel: ao.mktDeleteConfirmBtn,
                        tone: 'danger',
                      });
                      if (!ok) return;
                      setBusyCouponId(c.id);
                      try {
                        await deleteCouponMutation.mutateAsync(c.id);
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                      } finally {
                        setBusyCouponId(null);
                      }
                    }}
                    className="p-1.5 rounded-lg cursor-pointer disabled:opacity-50"
                    style={{ color: 'var(--danger)' }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
          <PaginationBar
            page={safeCouponPage}
            totalPages={couponTotalPages}
            totalItems={coupons.length}
            onPageChange={setCouponPage}
          />
        </div>
      )}

      {/* Tab 2：余额充值卡密 (CDK) 批量制卡 */}
      {subTab === 'cdks' && (
        <div className="paper-card rounded-2xl p-6 space-y-4">
          <div
            className="flex items-center gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <Ticket className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h2 className="font-editorial text-xl font-semibold">{ao.mktCdkTitle}</h2>
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (generatingCdk) return;
              const amtNum = Number(cdkAmt);
              const countNum = Number(cdkCount);
              if (!Number.isFinite(amtNum) || amtNum <= 0 || !Number.isFinite(countNum) || countNum < 1) {
                showToast(aa.domActionFailErr);
                return;
              }
              try {
                const res = await generateCdksMutation.mutateAsync({
                  amount: amtNum,
                  count: countNum,
                  batch_note: cdkNote,
                });
                setLastBatch(res.generated);
                generateCdksMutation.reset();
                setCdkNote('');
                showToast(fmt(ao.mktCdkGeneratedToast, { count: res.count, amount: amtNum }));
              } catch (err) {
                showToast(err instanceof Error ? err.message : aa.domActionFailErr);
              }
            }}
            className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs"
          >
            <div>
              <div className="block text-[11px] mb-1" style={{ color: 'var(--ink-muted)' }}>
                {ao.mktCdkAmtLabel}
              </div>
              <input
                aria-label={ao.mktCdkAmtLabel}
                type="number"
                min={1}
                required
                value={cdkAmt}
                onChange={(e) => setCdkAmt(e.target.value)}
                className="acct-input font-mono-num"
              />
            </div>
            <div>
              <div className="block text-[11px] mb-1" style={{ color: 'var(--ink-muted)' }}>
                {ao.mktCdkCountLabel}
              </div>
              <input
                aria-label={ao.mktCdkCountLabel}
                type="number"
                min={1}
                max={50}
                required
                value={cdkCount}
                onChange={(e) => setCdkCount(e.target.value)}
                className="acct-input font-mono-num"
              />
            </div>
            <div>
              <div className="block text-[11px] mb-1" style={{ color: 'var(--ink-muted)' }}>
                {ao.mktCdkNoteLabel}
              </div>
              <input
                aria-label={ao.mktCdkNoteLabel}
                value={cdkNote}
                onChange={(e) => setCdkNote(e.target.value)}
                placeholder={ao.mktCdkNotePh}
                className="acct-input"
              />
            </div>
            <button
              type="submit"
              disabled={generatingCdk}
              className="sm:col-span-3 py-2 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1 disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              <Plus className="w-3.5 h-3.5" />
              {ao.mktCdkGenBtn}
            </button>
          </form>

          {lastBatch.length > 0 && (
            <div
              className="p-3 rounded-xl border space-y-2 text-xs"
              style={{ borderColor: 'var(--success)', backgroundColor: 'var(--success-soft)' }}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold" style={{ color: 'var(--success)' }}>
                  {fmt(ao.mktBatchTitle, { count: lastBatch.length })}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(lastBatch.join('\n'));
                      setCopiedBatch(true);
                      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                      copyTimerRef.current = window.setTimeout(() => setCopiedBatch(false), 1600);
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                    }
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/80 text-[11px] font-medium cursor-pointer"
                  style={{ color: 'var(--ink-primary)' }}
                >
                  {copiedBatch ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedBatch ? ao.mktCopiedAll : ao.mktCopyAllBtn}
                </button>
              </div>
              <pre className="font-mono-num text-[11px] max-h-24 overflow-y-auto">{lastBatch.join('\n')}</pre>
            </div>
          )}

          <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
            {pagedCdks.map((k) => (
              <div
                key={k.id}
                className="px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-xs"
                style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
              >
                <div className="min-w-0">
                  <span className="font-mono-num font-semibold">{k.code}</span>
                  <span className="ml-2 font-mono-num" style={{ color: 'var(--accent)' }}>
                    ¥{k.amount}
                  </span>
                  {k.used_by_email && (
                    <span className="ml-2 text-[10.5px]" style={{ color: 'var(--ink-muted)' }}>
                      {fmt(ao.mktCdkRedeemedBy, { email: k.used_by_email })}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px]"
                    style={{
                      backgroundColor: k.status === 'available' ? 'var(--success-soft)' : 'var(--bg-subtle)',
                      color: k.status === 'available' ? 'var(--success)' : 'var(--ink-muted)',
                    }}
                  >
                    {k.status === 'available' ? ao.mktCdkAvail : ao.mktCdkUsed}
                  </span>
                  {k.status === 'available' && (
                    <button
                      type="button"
                      disabled={deletingCdkId === k.id}
                      aria-label={ao.mktDeleteConfirmBtn}
                      onClick={async () => {
                        if (deletingCdkId !== null) return;
                        setDeletingCdkId(k.id);
                        try {
                          await deleteCdkMutation.mutateAsync(k.id);
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : aa.domActionFailErr);
                        } finally {
                          setDeletingCdkId(null);
                        }
                      }}
                      className="p-1 rounded cursor-pointer disabled:opacity-50"
                      style={{ color: 'var(--danger)' }}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <PaginationBar
            page={safeCdkPage}
            totalPages={cdkTotalPages}
            totalItems={cdks.length}
            onPageChange={setCdkPage}
          />
        </div>
      )}

      {/* Tab 3：主站推广返佣配置 */}
      {subTab === 'affiliate' && settingsDraft && setSettingsDraft && (
        <Suspense
          fallback={
            <div className="paper-card rounded-2xl p-10 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
          }
        >
          <LazyAdminAffiliateSettingsCard
            settingsDraft={settingsDraft}
            setSettingsDraft={setSettingsDraft}
            onStorefrontUpdated={onStorefrontUpdated}
            showToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
}
