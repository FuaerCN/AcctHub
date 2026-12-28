import { host } from '../../host';
import { CheckoutHistory } from './CheckoutHistory';
/**
 * 会员中心充值中心 Tab（在线余额充值与 CDK 卡密兑换）
 */

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, KeyRound, Loader2, Sparkles, Ticket, Wallet } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_MIN_TOPUP_AMOUNT, MAX_TOPUP_AMOUNT } from '../../../shared/domain/payment-plugin-settings';
import { type Method, type Receipt, type RechargeInput, rechargeHistory } from '../../api/recharge.api';
import { TurnstileWidget } from '../../components/TurnstileWidget';
import { fmt } from '../../i18n';
import { useAccountI18n } from '../../i18n/namespaces/account';
import { isSafeNavigateUrl } from '../../lib/uiHelpers';
import {
  useAccountRechargeIntentMutation,
  useInvalidateAccount,
  useRedeemCdkMutation,
} from '../../queries/account.queries';
import type { BootstrapPayload, UserProfile } from '../../types';
import { RecentRecharges, RechargeReceipt } from './RechargeReceipt';

interface AccountRechargeTabProps {
  user: UserProfile;
  bootstrap?: BootstrapPayload | null;
  onRefreshUser: () => void;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}

export function AccountRechargeTab({
  user,
  bootstrap,
  onRefreshUser,
  onToast,
  onError,
}: AccountRechargeTabProps) {
  const acc = useAccountI18n();
  const invalidateAccount = useInvalidateAccount();
  const rechargeIntent = useAccountRechargeIntentMutation();
  const redeemCdkMutation = useRedeemCdkMutation();
  const minTopup = host.topup?.amount ?? bootstrap?.recharge?.min_topup ?? DEFAULT_MIN_TOPUP_AMOUNT;
  const maxTopup = host.topup?.amount ?? bootstrap?.recharge?.max_topup ?? MAX_TOPUP_AMOUNT;
  const rawCdkPurchaseUrl = bootstrap?.recharge?.cdk_purchase_url || '';
  const cdkPurchaseUrl = isSafeNavigateUrl(rawCdkPurchaseUrl) ? rawCdkPurchaseUrl.trim() : '';
  const cdkPurchaseLabel = bootstrap?.recharge?.cdk_purchase_label || acc.cdkBuyExternalDefaultBtn;
  const [rechargeAmt, setRechargeAmt] = useState(() => Math.min(maxTopup, Math.max(100, minTopup)));
  const quickAmounts = useMemo(() => {
    const base = [10, 50, 100, 200, 500, 1000].filter((v) => v >= minTopup && v <= maxTopup);
    if (!base.includes(minTopup) && minTopup <= maxTopup) {
      return [minTopup, ...base].slice(0, 6);
    }
    return base.slice(0, 6);
  }, [minTopup, maxTopup]);

  useEffect(() => {
    setRechargeAmt((prev) => Math.min(maxTopup, Math.max(prev, minTopup)));
  }, [minTopup, maxTopup]);
  const [selectedProvider, setSelectedProvider] = useState<Method>();
  const [activeIntent, setActiveIntent] = useState<Receipt | null>(null);
  const [cdkInput, setCdkInput] = useState('');
  const redeeming = redeemCdkMutation.isPending;
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);
  const queryClient = useQueryClient();
  const history = useQuery({
    queryKey: ['account', 'recharges'],
    queryFn: ({ signal }) => rechargeHistory(signal),
    retry: false,
  });
  const handled = useRef(false);
  useEffect(() => {
    if (!history.data || handled.current) return;
    const params = new URLSearchParams(window.location.search);
    const row = history.data.items.find(
      (item) =>
        (item.method === 'Stripe' && params.get('topup') === item.id) ||
        (item.method === 'Epay' && params.get('epay') === item.id)
    );
    if (!row) return;
    handled.current = true;
    setActiveIntent(row);
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }, [history.data]);
  const [channel, setChannel] = useState<'wxpay' | 'alipay'>('alipay');
  const previous = useRef<RechargeInput | null>(null);
  const paymentMethods =
    history.data?.methods.map((id) => ({ id, name: id.endsWith('20') ? `USDT · ${id}` : id })) ?? [];
  const provider =
    paymentMethods.find((method) => method.id === selectedProvider)?.id ?? paymentMethods[0]?.id;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-editorial text-2xl sm:text-3xl font-semibold">{acc.rechargeTitle}</h1>
        <p className="text-xs mt-1" style={{ color: 'var(--ink-muted)' }}>
          {acc.rechargeCurrBalance}
          <strong className="font-mono-num text-sm" style={{ color: 'var(--success)' }}>
            ¥{user.balance.toFixed(2)}
          </strong>
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!provider || rechargeIntent.isPending || activeIntent) return;
            onError('');
            try {
              if (!/^\d+(?:\.\d{1,2})?$/.test(String(rechargeAmt))) throw new Error('INVALID');
              const [whole, decimals = ''] = String(rechargeAmt).split('.');
              const cents = String(BigInt(whole) * 100n + BigInt(decimals.padEnd(2, '0')));
              if (
                previous.current?.cents !== cents ||
                previous.current.method !== provider ||
                previous.current.channel !== channel
              ) {
                previous.current = { method: provider, requestId: crypto.randomUUID(), cents, channel };
              }
              const receipt = await rechargeIntent.mutateAsync(previous.current);
              previous.current = null;
              setActiveIntent(receipt);
            } catch {
              void history.refetch();
              onError(acc.rechargeFailErr);
            }
          }}
          className="paper-card rounded-2xl p-6 space-y-4"
        >
          <div
            className="flex items-center gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <Wallet className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h2 className="font-editorial text-xl font-semibold">{acc.rechargeOnlineTitle}</h2>
          </div>
          <div className="flex flex-wrap gap-2">
            {quickAmounts.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setRechargeAmt(v)}
                className="px-3.5 py-1.5 rounded-xl border text-xs font-mono-num font-semibold cursor-pointer"
                style={{
                  borderColor: rechargeAmt === v ? 'var(--accent)' : 'var(--border-color)',
                  backgroundColor: rechargeAmt === v ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  color: rechargeAmt === v ? 'var(--accent)' : 'var(--ink-primary)',
                }}
              >
                ¥{v}
              </button>
            ))}
          </div>
          <div>
            <label htmlFor="recharge-custom-amt" className="block text-xs font-semibold mb-1">
              {minTopup === maxTopup ? acc.rechargeOnlineTitle : acc.rechargeCustomAmtLabel}
            </label>
            <input
              id="recharge-custom-amt"
              type="number"
              min={minTopup}
              max={maxTopup}
              step="0.01"
              readOnly={minTopup === maxTopup}
              required
              value={rechargeAmt}
              onChange={(e) => setRechargeAmt(Number(e.target.value))}
              className="acct-input font-mono-num"
            />
          </div>
          {!!history.data?.unavailable.length && (
            <button type="button" className="text-xs underline" onClick={() => void history.refetch()}>
              {history.data.unavailable.join(' · ')} · {acc.affRetryBtn}
            </button>
          )}
          {history.isLoading ? (
            <Loader2 className="animate-spin" />
          ) : history.error ? (
            <button type="button" onClick={() => void history.refetch()}>
              {acc.affRetryBtn}
            </button>
          ) : paymentMethods.length > 0 ? (
            <label className="block space-y-1">
              <span className="block text-xs font-semibold">{acc.rechargePaymentLabel}</span>
              <select
                className="acct-input"
                value={provider}
                onChange={(e) => {
                  setSelectedProvider(paymentMethods.find((method) => method.id === e.target.value)?.id);
                }}
              >
                {paymentMethods.map((method) => (
                  <option key={method.id} value={method.id}>
                    {method.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            bootstrap &&
            !history.data?.unavailable.length && (
              <div className="space-y-2">
                <p className="text-xs" style={{ color: 'var(--ink-secondary)' }}>
                  {acc.rechargeNoPaymentMethods}
                </p>
                {cdkPurchaseUrl && (
                  <a
                    href={cdkPurchaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold no-underline"
                    style={{
                      borderColor: 'var(--accent)',
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                    }}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{cdkPurchaseLabel}</span>
                  </a>
                )}
              </div>
            )
          )}
          {provider === 'Epay' && !host.topup && (
            <select
              aria-label="Epay"
              className="acct-input"
              value={channel}
              onChange={(e) => setChannel(e.target.value === 'wxpay' ? 'wxpay' : 'alipay')}
            >
              <option value="alipay">Alipay</option>
              <option value="wxpay">WeChat Pay</option>
            </select>
          )}
          <button
            type="submit"
            disabled={rechargeIntent.isPending || !!activeIntent || !provider}
            className="w-full py-2.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {rechargeIntent.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            {fmt(acc.rechargeSubmitBtn, { amount: rechargeAmt })}
          </button>
        </form>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (redeeming) return;
            onError('');
            try {
              const res = await redeemCdkMutation.mutateAsync({
                code: cdkInput,
                turnstile_token: turnstileToken || undefined,
              });
              setCdkInput('');
              setTurnstileToken('');
              setTurnstileReset((n) => n + 1);
              onRefreshUser();
              onToast(
                fmt(acc.cdkSuccessToast, {
                  added: res.added.toFixed(2),
                  balance: res.balance.toFixed(2),
                })
              );
            } catch (err) {
              onError(err instanceof Error ? err.message : acc.cdkFailErr);
              setTurnstileToken('');
              setTurnstileReset((n) => n + 1);
            }
          }}
          className="paper-card rounded-2xl p-6 space-y-4"
        >
          <div
            className="flex items-center gap-2 pb-3 border-b"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <Ticket className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h2 className="font-editorial text-xl font-semibold">{acc.cdkTitle}</h2>
          </div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
            {acc.cdkDesc}
          </p>
          {cdkPurchaseUrl && (
            <div
              className="p-3 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs"
              style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <span className="text-[11px] leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
                {acc.cdkBuyExternalHint}
              </span>
              <a
                href={cdkPurchaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold no-underline shrink-0"
                style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{cdkPurchaseLabel}</span>
              </a>
            </div>
          )}
          <div>
            <label htmlFor="recharge-cdk-input" className="block text-xs font-semibold mb-1">
              {acc.cdkInputLabel}
            </label>
            <input
              id="recharge-cdk-input"
              type="text"
              required
              value={cdkInput}
              onChange={(e) => setCdkInput(e.target.value.toUpperCase())}
              placeholder={acc.cdkPlaceholder}
              className="acct-input font-mono-num tracking-wider"
            />
          </div>
          <TurnstileWidget
            enabled={bootstrap?.security?.turnstile_enabled}
            siteKey={bootstrap?.security?.turnstile_site_key}
            action="redeem_cdk"
            resetSignal={turnstileReset}
            onToken={setTurnstileToken}
          />
          <button
            type="submit"
            disabled={redeeming}
            className="w-full py-2.5 rounded-xl border text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5"
            style={{
              borderColor: 'var(--accent)',
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            {redeeming ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <KeyRound className="w-3.5 h-3.5" />
            )}
            {acc.cdkSubmitBtn}
          </button>
        </form>
      </div>
      <CheckoutHistory refresh={onRefreshUser} />
      <RecentRecharges items={history.data?.items ?? []} select={setActiveIntent} />
      {activeIntent && (
        <RechargeReceipt
          key={activeIntent.id}
          initial={activeIntent}
          onClose={() => {
            setActiveIntent(null);
            void history.refetch();
          }}
          onPaid={() => {
            onRefreshUser();
            void invalidateAccount();
            void queryClient.invalidateQueries({ queryKey: ['store'] });
            void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
          }}
        />
      )}
    </div>
  );
}
