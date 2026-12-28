/**
 * 代理分站工作台核心域 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agentApi } from '../api/agent.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useAgentTiersQuery() {
  return useQuery({
    queryKey: queryKeys.agentTiers(),
    queryFn: () => agentApi.getTiers(),
    staleTime: 60_000,
  });
}

export function useAgentMeQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agentMe(),
    queryFn: () => agentApi.getMe(),
    enabled,
  });
}

export function useAgentPricingQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agentPricing(),
    queryFn: () => agentApi.getPricing(),
    enabled,
  });
}

export function useAgentNoticesQuery(enabled: boolean, userId?: number) {
  return useQuery({
    queryKey: queryKeys.agentNotices(userId),
    queryFn: () => agentApi.getNotices(),
    enabled,
  });
}

export function useAgentTicketsQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agentTickets(),
    queryFn: () => agentApi.listTickets(),
    enabled,
    // 每 20 秒轮询并在窗口重新聚焦时刷新；鉴权失效或后台标签页自动暂停轮询防空转风暴
    refetchInterval: (query) => (enabled && query.state.status !== 'error' ? 20_000 : false),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useAgentMailConfigQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agentMailConfig(),
    queryFn: () => agentApi.getMailConfig(),
    enabled,
  });
}

export function useAgentAffiliateConfigQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.agentAffiliateConfig(),
    queryFn: () => agentApi.getAffiliateConfig(),
    enabled,
  });
}

export function useAgentRechargeMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.recharge>[0]) => agentApi.recharge(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void qc.invalidateQueries({ queryKey: ['account'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: true });
    },
  });
}

export function useAgentBrandUpdateMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.updateBrand>[0]) => agentApi.updateBrand(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: true });
    },
  });
}

export function useAgentRotateKeyMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: () => agentApi.rotateKey(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useAgentSetCustomPriceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.setCustomPrice>[0]) => agentApi.setCustomPrice(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPricing() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useAgentBatchPricingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.batchSetPricing>[0]) =>
      agentApi.batchSetPricing(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPricing() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useAgentUpdateProductOverrideMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      payload,
    }: {
      productId: number;
      payload: Parameters<typeof agentApi.updateProductOverride>[1];
    }) => agentApi.updateProductOverride(productId, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPricing() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useAgentResetProductOverrideMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (productId: number) => agentApi.resetProductOverride(productId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPricing() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useAgentUpdateIpWhitelistMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ipWhitelist: string) => agentApi.updateIpWhitelist(ipWhitelist),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useCheckAgentSlugMutation() {
  return useMutation({
    mutationFn: (slug: string) => agentApi.checkSlug(slug),
  });
}

export function useTestResellerApiMutation() {
  return useMutation({
    mutationFn: ({ apiKey, endpoint }: { apiKey: string; endpoint: '/balance' | '/products' }) =>
      agentApi.testResellerApi(apiKey, endpoint),
  });
}
