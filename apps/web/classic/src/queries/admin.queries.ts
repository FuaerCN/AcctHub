/**
 * 总控后台、财务对账、会员管理、AI 与上游货源 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UserAccountStatus } from '../../shared/index';
import { adminApi } from '../api/admin.api';
import { aiApi } from '../api/ai.api';
import { upstreamApi } from '../api/upstream.api';
import { usePrivateSessionScope } from '../app/PrivateSession';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useAdminOverviewQuery(enabled = true) {
  const scope = usePrivateSessionScope();
  return useQuery({
    queryKey: queryKeys.adminOverview(scope),
    queryFn: ({ signal }) => adminApi.overview(signal),
    enabled,
    retry: false,
  });
}

export function useAdminFinanceQuery(days: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminFinance(days),
    queryFn: () => adminApi.financeReconciliation(days),
    enabled,
  });
}

export function useAdminCashflowsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminCashflows(),
    queryFn: () => adminApi.financeCashflows(),
    enabled,
  });
}

export function useAdminMembersQuery(
  params: {
    q?: string;
    role?: 'all' | 'user' | 'agent' | 'admin';
    status?: 'all' | UserAccountStatus;
    page?: number;
    page_size?: number;
  },
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.adminMembers({
      q: params.q,
      role: params.role,
      status: params.status,
      page: params.page,
    }),
    queryFn: () => adminApi.listMembers(params),
    enabled,
  });
}

export function useAdminMemberTransactionsQuery(userId: number | null) {
  return useQuery({
    queryKey: queryKeys.adminMemberTransactions(userId || 0),
    queryFn: () => adminApi.listMemberTransactions(userId || 0),
    enabled: Boolean(userId && userId > 0),
  });
}

export function useAdjustMemberBalanceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, amount, reason }: { userId: number; amount: number; reason: string }) =>
      adminApi.adjustMemberBalance(userId, { amount, reason }),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: ['admin', 'members'] });
      void qc.invalidateQueries({ queryKey: queryKeys.adminMemberTransactions(vars.userId) });
      void qc.invalidateQueries({ queryKey: ['admin', 'finance'] });
    },
  });
}

export function useUpdateMemberStatusMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      userId,
      status,
      reason,
    }: {
      userId: number;
      status: UserAccountStatus;
      reason?: string;
    }) => adminApi.updateMemberStatus(userId, { status, reason }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'members'] });
    },
  });
}

export function useRevokeMemberSessionsMutation() {
  return useMutation({
    mutationFn: (userId: number) => adminApi.revokeMemberSessions(userId),
  });
}

export function useDeleteMemberMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: number) => adminApi.deleteMember(userId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'members'] });
    },
  });
}

export function useAdminMailConfigQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.adminMailConfig(),
    queryFn: () => adminApi.getMailConfig(),
    enabled,
  });
}

export function useAdminAiConfigQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminAiConfig(),
    queryFn: () => aiApi.getConfig(),
    enabled,
  });
}

export function useUpdateAiConfigMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof aiApi.updateConfig>[0]) => aiApi.updateConfig(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminAiConfig() });
    },
  });
}

export function useTestAiConnectionMutation() {
  return useMutation({
    mutationFn: () => aiApi.testConnection(),
  });
}

export function useOptimizeProductAiMutation() {
  return useMutation({
    mutationFn: (payload: Parameters<typeof aiApi.optimizeProduct>[0]) => aiApi.optimizeProduct(payload),
  });
}

export function useAdminCardsQuery(productId: number | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminCards(productId || 0),
    queryFn: () => adminApi.listCards(productId || 0),
    enabled: Boolean(productId && productId > 0 && enabled),
  });
}

export function useImportCardsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      productId: number;
      specId: string;
      lines: string;
      options?: { is_loop?: boolean; dedupe?: boolean };
    }) => adminApi.importCards(input.productId, input.specId, input.lines, input.options),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCards(vars.productId) });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useDeleteCardMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ cardId }: { cardId: number; productId: number }) => adminApi.deleteCard(cardId),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCards(vars.productId) });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useUpdateAdminSettingsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (settings: Record<string, string>) => adminApi.updateSettings(settings),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminSettings() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

// ============================================================================
// 商品目录管理（商品 / 分组 / 子分类）
// ============================================================================

export function useCreateAdminProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Record<string, unknown>) => adminApi.createProduct(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useUpdateAdminProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Record<string, unknown> }) =>
      adminApi.updateProduct(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useDeleteAdminProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteProduct(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useCreateAdminGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createGroup>[0]) => adminApi.createGroup(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useUpdateAdminGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof adminApi.updateGroup>[1] }) =>
      adminApi.updateGroup(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useReorderAdminGroupsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderedIds: number[]) => adminApi.reorderGroups(orderedIds),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useDeleteAdminGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteGroup(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useCreateAdminCategoryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createCategory>[0]) => adminApi.createCategory(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useUpdateAdminCategoryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof adminApi.updateCategory>[1] }) =>
      adminApi.updateCategory(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useReorderAdminCategoriesMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderedIds: number[]) => adminApi.reorderCategories(orderedIds),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useDeleteAdminCategoryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteCategory(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

// ============================================================================
// 支付网关插件与实时汇率同步
// ============================================================================

export function useUpdateAdminPaymentPluginMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: Parameters<typeof adminApi.updatePaymentPlugin>[1];
    }) => adminApi.updatePaymentPlugin(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useSyncAdminPaymentFxMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => adminApi.syncPaymentFx(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

// ============================================================================
// 代理商管理与代理等级配置
// ============================================================================

export function useUpdateAdminAgentMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof adminApi.updateAgent>[1] }) =>
      adminApi.updateAgent(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function usePreviewAdminAgentTierLossMutation() {
  return useMutation({
    mutationFn: ({ id, discountRate }: { id: number; discountRate: number }) =>
      adminApi.previewAgentTierLoss(id, discountRate),
  });
}

export function usePreviewNewAdminAgentTierLossMutation() {
  return useMutation({
    mutationFn: ({ code, discountRate }: { code: string; discountRate: number }) =>
      adminApi.previewNewAgentTierLoss(code, discountRate),
  });
}

export function useCreateAdminAgentTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createAgentTier>[0]) =>
      adminApi.createAgentTier(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentTiers() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpdateAdminAgentTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof adminApi.updateAgentTier>[1] }) =>
      adminApi.updateAgentTier(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentTiers() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useDeleteAdminAgentTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteAgentTier(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentTiers() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpstreamSourcesQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreamSources(),
    queryFn: () => upstreamApi.listSources(),
    enabled,
  });
}

export function useUpstreamItemsQuery(sourceId: number | null) {
  return useQuery({
    queryKey: queryKeys.upstreamItems(sourceId || 0),
    queryFn: () => upstreamApi.listItems(sourceId || 0),
    enabled: Boolean(sourceId),
  });
}

export function useUpstreamBindingsQuery(productId?: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreamBindings(productId),
    queryFn: () => upstreamApi.listBindings(productId),
    enabled,
  });
}

export function useUpstreamLedgerQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreamLedger(),
    queryFn: () => upstreamApi.getLedger(),
    enabled,
  });
}
