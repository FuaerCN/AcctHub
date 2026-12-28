/**
 * 代理分站运营扩展域 TanStack Query v5 Hooks（私有商品、卡密、本店订单/会员、提现、域名、优惠券、收款配置）
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agentApi } from '../api/agent.api';
import { tenantAgentApi } from '../api/tenant-agent.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useAgentPrivateProductsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentPrivateProducts(),
    queryFn: () => tenantAgentApi.listPrivateProducts(),
    enabled,
  });
}

export function useAgentPrivateCardsQuery(productId: number | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentPrivateCards(productId || 0),
    queryFn: () => tenantAgentApi.listPrivateCards(productId || 0),
    enabled: Boolean(productId && productId > 0 && enabled),
  });
}

export function useCreateAgentPrivateProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Record<string, unknown>) => tenantAgentApi.createPrivateProduct(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateProducts() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useUpdateAgentPrivateProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Record<string, unknown> }) =>
      tenantAgentApi.updatePrivateProduct(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateProducts() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useDeleteAgentPrivateProductMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.deletePrivateProduct(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateProducts() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
    },
  });
}

export function useImportAgentPrivateCardsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      productId: number;
      lines: string;
      specId?: string;
      options?: { is_loop?: boolean; dedupe?: boolean };
    }) => tenantAgentApi.importPrivateCards(input.productId, input.lines, input.specId, input.options),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateCards(vars.productId) });
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateProducts() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useDeleteAgentPrivateCardMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ cardId }: { cardId: number; productId: number }) =>
      tenantAgentApi.deletePrivateCard(cardId),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateCards(vars.productId) });
      void qc.invalidateQueries({ queryKey: queryKeys.agentPrivateProducts() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useAgentStoreOrdersQuery(
  params: { q?: string; status?: string; page?: number; limit?: number },
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.agentStoreOrders(params),
    queryFn: () => tenantAgentApi.listStoreOrders(params),
    enabled,
  });
}

export function useAgentStoreMembersQuery(
  params: { q?: string; page?: number; limit?: number },
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.agentStoreMembers(params),
    queryFn: () => tenantAgentApi.listStoreMembers(params),
    enabled,
  });
}

export function useAgentWithdrawalsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentWithdrawals(),
    queryFn: () => agentApi.listWithdrawals(),
    enabled,
  });
}

export function useCreateAgentWithdrawalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.createWithdrawal>[0]) =>
      agentApi.createWithdrawal(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentWithdrawals() });
      void qc.invalidateQueries({ queryKey: ['agent', 'funds'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: false });
    },
  });
}

export function useAgentAffiliateConfigUpdateMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.updateAffiliateConfig>[0]) =>
      agentApi.updateAffiliateConfig(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentAffiliateConfig() });
      void qc.invalidateQueries({ queryKey: ['account', 'affiliate'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useAgentDomainsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentDomains(),
    queryFn: () => tenantAgentApi.listDomains(),
    enabled,
  });
}

export function useBindAgentDomainMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: { hostname: string; is_primary?: boolean }) => tenantAgentApi.bindDomain(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentDomains() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useSetPrimaryAgentDomainMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.setPrimaryDomain(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentDomains() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useVerifyAgentDomainMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.verifyDomainById(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentDomains() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useDeleteAgentDomainMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.deleteDomain(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentDomains() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useAgentSiteSettingsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentSiteSettings(),
    queryFn: () => tenantAgentApi.getSiteSettings(),
    enabled,
  });
}

export function useUpdateAgentSiteSettingsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof tenantAgentApi.updateSiteSettings>[0]) =>
      tenantAgentApi.updateSiteSettings(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentSiteSettings() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useAgentCouponsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentCoupons(),
    queryFn: () => tenantAgentApi.listCoupons(),
    enabled,
  });
}

export function useCreateAgentCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof tenantAgentApi.createCoupon>[0]) =>
      tenantAgentApi.createCoupon(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentCoupons() });
    },
  });
}

export function useToggleAgentCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) =>
      tenantAgentApi.toggleCoupon(id, isActive),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentCoupons() });
    },
  });
}

export function useDeleteAgentCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.deleteCoupon(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentCoupons() });
    },
  });
}

export function useAgentHelpQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentHelp(),
    queryFn: () => tenantAgentApi.listHelp(),
    enabled,
  });
}

export function useCreateAgentHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof tenantAgentApi.createHelp>[0]) =>
      tenantAgentApi.createHelp(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentHelp() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

export function useUpdateAgentHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof tenantAgentApi.updateHelp>[1] }) =>
      tenantAgentApi.updateHelp(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentHelp() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

export function useDeleteAgentHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => tenantAgentApi.deleteHelp(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentHelp() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

export function useAgentPaymentPluginsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentPaymentPlugins(),
    queryFn: () => tenantAgentApi.listOwnPaymentPlugins(),
    enabled,
  });
}

export function useUpdateAgentOwnPaymentPluginMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: { enabled?: boolean; config?: Record<string, unknown> };
    }) => tenantAgentApi.updateOwnPaymentPlugin(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentPaymentPlugins() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useRetryAgentOrderDeliveryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderNo: string) => tenantAgentApi.retryOrderDelivery(orderNo),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'store-orders'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: false });
    },
  });
}

export function useAgentTicketDetailQuery(ticketId: number | null) {
  return useQuery({
    queryKey: queryKeys.agentTicket(ticketId || 0),
    queryFn: () => agentApi.getTicket(ticketId || 0),
    enabled: Boolean(ticketId && ticketId > 0),
  });
}

export function useReplyAgentTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      content,
      revision,
      markResolved = false,
    }: {
      id: number;
      content: string;
      revision: number;
      markResolved?: boolean;
    }) => agentApi.replyTicket(id, content, markResolved, revision),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentTicket(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.agentTickets() });
    },
  });
}

export function useEscalateAgentTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, note }: { id: number; note?: string }) => agentApi.escalateTicket(id, note),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentTicket(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.agentTickets() });
    },
  });
}

export function useAgentMyStoreEntryQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.agentMyStoreEntry(),
    queryFn: () => tenantAgentApi.getMyStoreEntry(),
    enabled,
  });
}

// ============================================================================
// 分站订单重发通知、分站公告/弹窗与下级代理等级管理
// ============================================================================

export function useResendAgentOrderEmailMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderNo: string) => agentApi.resendOrderEmail(orderNo),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'store-orders'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpdateAgentNoticeSettingsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Record<string, string>) => agentApi.updateNoticeSettings(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'notices'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useDeleteAgentDownlinePopupHistoryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (historyId: string) => agentApi.deleteDownlinePopupHistory(historyId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'notices'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useCreateAgentAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.createAnnouncement>[0]) =>
      agentApi.createAnnouncement(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'notices'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useUpdateAgentAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: Parameters<typeof agentApi.updateAnnouncement>[1];
    }) => agentApi.updateAnnouncement(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'notices'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useDeleteAgentAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => agentApi.deleteAnnouncement(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', 'notices'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useCreateAgentDownlineTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof agentApi.createDownlineTier>[0]) =>
      agentApi.createDownlineTier(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpdateAgentDownlineTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: Parameters<typeof agentApi.updateDownlineTier>[1];
    }) => agentApi.updateDownlineTier(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useDeleteAgentDownlineTierMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => agentApi.deleteDownlineTier(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpdateAgentDirectDownlineMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      downlineId,
      payload,
    }: {
      downlineId: number;
      payload: Parameters<typeof agentApi.updateDirectDownline>[1];
    }) => agentApi.updateDirectDownline(downlineId, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}
