/**
 * 代理开通与补差升级的「先支付后提交申请」状态与弹窗编排 Hook
 */

import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { discountDisplay } from '../../../shared/domain/money';
import { fmt } from '../../i18n';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import { toast } from '../../lib/toast';
import { useAgentRechargeMutation, useCheckAgentSlugMutation } from '../../queries/agent.queries';
import type { AgentInfo, AgentTierInfo, PaymentIntentInfo, PaymentMethod, UserProfile } from '../../types';
import type { TierPayConfirmPayload } from './AgentTierPayModal';

const AgentTierPayModal = lazy(() =>
  import('./AgentTierPayModal').then((m) => ({ default: m.AgentTierPayModal }))
);
const AsyncCashierModal = lazy(() =>
  import('../../components/AsyncCashierModal').then((m) => ({ default: m.AsyncCashierModal }))
);

export function useAgentTierPay(opts: {
  user: UserProfile | null;
  isSuperAdmin: boolean;
  agent: AgentInfo | null;
  meLoading: boolean;
  meFetching?: boolean;
  totalRecharged: number;
  balance: number;
  neutralBaseDomain?: string;
  paymentMethods: PaymentMethod[];
  onOpenAuth: () => void;
  onRefetchMe: () => Promise<unknown>;
  onRefreshUser: () => void;
  showToast: (msg: string) => void;
}) {
  const {
    user,
    isSuperAdmin,
    agent,
    meLoading,
    meFetching = false,
    totalRecharged,
    balance,
    neutralBaseDomain,
    paymentMethods,
    onOpenAuth,
    onRefetchMe,
    onRefreshUser,
    showToast,
  } = opts;
  const ag = useAgentI18n();
  const rechargeMutation = useAgentRechargeMutation();
  const checkSlugMutation = useCheckAgentSlugMutation();
  const recharging = rechargeMutation.isPending;
  const mountedRef = useRef(true);
  const confirmBusyRef = useRef(false);
  const sessionUserId = user?.id ?? null;
  const latestUserIdRef = useRef<number | null>(sessionUserId);
  latestUserIdRef.current = sessionUserId;
  const prevUserIdRef = useRef<number | null>(sessionUserId);
  const paySessionSeqRef = useRef(0);
  const [payModalTier, setPayModalTier] = useState<AgentTierInfo | null>(null);
  const [pendingAfterAuthTier, setPendingAfterAuthTier] = useState<AgentTierInfo | null>(null);
  const [activeIntent, setActiveIntent] = useState<{
    intent: PaymentIntentInfo;
    tier: AgentTierInfo;
    isUpgrade: boolean;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      paySessionSeqRef.current += 1;
      confirmBusyRef.current = false;
    };
  }, []);

  // 退出登录或切换账号时立即吊销在途升级支付世代并关闭旧会话收银弹窗
  useEffect(() => {
    if (prevUserIdRef.current === sessionUserId) return;
    prevUserIdRef.current = sessionUserId;
    paySessionSeqRef.current += 1;
    confirmBusyRef.current = false;
    setPayModalTier(null);
    setActiveIntent(null);
    if (sessionUserId === null) {
      setPendingAfterAuthTier(null);
    }
  }, [sessionUserId]);

  // 未登录点击开通或升级代理后，完成登录即自动校验角色与差额并拉起支付收银弹窗
  useEffect(() => {
    if (!user || !pendingAfterAuthTier) return;
    if (isSuperAdmin) {
      setPendingAfterAuthTier(null);
      return;
    }
    if (meLoading || meFetching) return;
    if (!agent || pendingAfterAuthTier.min_recharge > totalRecharged) {
      setPayModalTier(pendingAfterAuthTier);
    }
    setPendingAfterAuthTier(null);
  }, [agent, isSuperAdmin, meFetching, meLoading, pendingAfterAuthTier, totalRecharged, user]);

  const openTierPay = (tier: AgentTierInfo) => {
    if (!user) {
      setPendingAfterAuthTier(tier);
      onOpenAuth();
      return;
    }
    setPayModalTier(tier);
  };

  const handleConfirmTierPay = async (payload: TierPayConfirmPayload) => {
    const tier = payModalTier;
    if (!tier || !user || recharging || confirmBusyRef.current) return;
    const reqSeq = paySessionSeqRef.current;
    const reqUserId = user.id;
    confirmBusyRef.current = true;
    toast.clearErrors();
    try {
      const res = await rechargeMutation.mutateAsync({
        target_tier_id: tier.id,
        target_tier_code: tier.code,
        payment_method: payload.paymentMethod,
        desired_slug: payload.desiredSlug,
        desired_brand_name: payload.desiredBrandName,
      });
      if (!mountedRef.current) return;
      if (paySessionSeqRef.current !== reqSeq || latestUserIdRef.current !== reqUserId) return;
      if (res.requires_payment && res.payment_intent) {
        setPayModalTier(null);
        setActiveIntent({ intent: res.payment_intent, tier, isUpgrade: Boolean(agent) });
        return;
      }
      const unlockedRate = res.unlocked_tier?.discount_rate || tier.discount_rate;
      const unlockedName = res.unlocked_tier?.name || tier.name;
      setPayModalTier(null);
      showToast(
        res.auto_created_agent
          ? fmt(ag.openSuccessToast, { name: unlockedName })
          : fmt(ag.upgradeSuccessToast, {
              name: unlockedName,
              ...discountDisplay(unlockedRate),
            })
      );
      onRefreshUser();
    } catch (err) {
      if (!mountedRef.current) return;
      if (paySessionSeqRef.current !== reqSeq || latestUserIdRef.current !== reqUserId) return;
      toast.error(err instanceof Error ? err.message : ag.tierActionFailErr);
    } finally {
      if (paySessionSeqRef.current === reqSeq) {
        confirmBusyRef.current = false;
      }
    }
  };

  const overlays =
    payModalTier !== null || activeIntent !== null ? (
      <Suspense fallback={null}>
        {payModalTier !== null && (
          <AgentTierPayModal
            open={Boolean(payModalTier)}
            tier={payModalTier}
            isUpgrade={Boolean(agent)}
            amountDue={Math.max(0, Number((payModalTier.min_recharge - totalRecharged).toFixed(2)))}
            userBalance={balance}
            neutralBaseDomain={neutralBaseDomain}
            paymentMethods={paymentMethods}
            submitting={recharging}
            onCheckSlug={(slug) => checkSlugMutation.mutateAsync(slug)}
            onClose={() => setPayModalTier(null)}
            onConfirmPay={(payload) => void handleConfirmTierPay(payload)}
          />
        )}
        {activeIntent !== null && (
          <AsyncCashierModal
            intent={activeIntent.intent}
            onClose={() => setActiveIntent(null)}
            onPaid={async () => {
              const paid = activeIntent;
              const paidSeq = paySessionSeqRef.current;
              const paidUserId = latestUserIdRef.current;
              setActiveIntent(null);
              if (paid) {
                showToast(
                  paid.isUpgrade
                    ? fmt(ag.upgradeSuccessToast, {
                        name: paid.tier.name,
                        ...discountDisplay(paid.tier.discount_rate),
                      })
                    : fmt(ag.openSuccessToast, { name: paid.tier.name })
                );
              }
              await onRefetchMe();
              if (!mountedRef.current) return;
              if (paySessionSeqRef.current !== paidSeq || latestUserIdRef.current !== paidUserId) return;
              onRefreshUser();
            }}
          />
        )}
      </Suspense>
    ) : null;

  return { recharging, openTierPay, overlays };
}
