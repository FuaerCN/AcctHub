/**
 * 总控后台运营子域（审计日志、订单检索/风控放行/人工履约、风控配置、SaaS 域名、退款、工单与卡密反查）
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { GlobalSaasPolicyDto, RiskControlConfig, RiskEmergencyMode } from '../../shared/index';
import { adminApi } from '../api/admin.api';
import { adminRefundApi, type RefundCommand, type RefundMode } from '../api/admin-refund.api';
import { adminRiskApi } from '../api/admin-risk.api';
import { tenantAdminApi } from '../api/tenant-admin.api';
import { upstreamApi } from '../api/upstream.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useAdminAuditLogsQuery(
  filters: { action?: string; target_type?: string; q?: string; days?: number; before?: string },
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.adminAuditLogs(filters),
    queryFn: () => adminApi.auditLogs(filters),
    enabled,
  });
}

export function useAdminOrdersQuery(
  params: { q?: string; status?: string; payment_method?: string; page?: number; page_size?: number },
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.adminOrders(params),
    queryFn: () => adminRiskApi.searchOrders(params),
    enabled,
  });
}

export function useAdminOrderDetailQuery(orderNo: string | null) {
  return useQuery({
    queryKey: queryKeys.adminOrderDetail(orderNo || ''),
    queryFn: () => adminRiskApi.getOrderDetail(orderNo as string),
    enabled: Boolean(orderNo),
  });
}

export function useAdminRiskOverviewQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminRiskOverview(),
    queryFn: () => adminRiskApi.getRiskOverview(),
    enabled,
  });
}

export function useUpdateRiskConfigMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cfg: RiskControlConfig) => adminRiskApi.updateRiskConfig(cfg),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
    },
  });
}

export function useSwitchEmergencyModeMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ mode, reason = '' }: { mode: RiskEmergencyMode; reason?: string }) =>
      adminRiskApi.switchEmergencyMode(mode, reason),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useSendRiskTestAlertMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => adminRiskApi.sendTestAlert(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
    },
  });
}

export function useAddIpBlacklistMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ipPattern, reason = '' }: { ipPattern: string; reason?: string }) =>
      adminRiskApi.addIpBlacklist(ipPattern, reason),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
    },
  });
}

export function useDeleteIpBlacklistMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminRiskApi.deleteIpBlacklist(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
    },
  });
}

export function useApproveRiskOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderNo, note = '' }: { orderNo: string; note?: string }) =>
      adminRiskApi.approveRiskOrder(orderNo, note),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useManualConfirmOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: ({
      orderNo,
      manualPayload = '',
      note = '',
    }: {
      orderNo: string;
      manualPayload?: string;
      note?: string;
    }) => adminRiskApi.manualConfirmOrder(orderNo, manualPayload, note),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: queryKeys.adminRiskOverview() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useManualFulfillOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: ({
      orderNo,
      payload,
    }: {
      orderNo: string;
      payload: { cards_text: string; upstream_order_no?: string; upstream_cost?: number };
    }) => upstreamApi.manualFulfillOrder(orderNo, payload),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
    },
  });
}

export function useAdminSaasPolicyQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminSaasPolicy(),
    queryFn: () => tenantAdminApi.getSaasPolicy(),
    enabled,
  });
}

export function useUpdateSaasPolicyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Partial<GlobalSaasPolicyDto>) => tenantAdminApi.updateSaasPolicy(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminSaasPolicy() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useAdminDomainsQuery(status?: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminDomains(status),
    queryFn: () => tenantAdminApi.listDomains(status),
    enabled,
  });
}

export function useAuthorizeDomainMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: {
        action: 'approve' | 'revoke' | 'sync' | 'set_expiry';
        expires_at?: string | null;
        note?: string;
      };
    }) => tenantAdminApi.authorizeDomain(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'domains'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useAdminRefundPolicyQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.adminRefundPolicy(),
    queryFn: () => adminRefundApi.getRefundPolicy(),
    enabled,
  });
}

export function useSaveRefundPolicyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ mode, version }: { mode: RefundMode; version: number }) =>
      adminRefundApi.saveRefundPolicy(mode, version),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminRefundPolicy() });
    },
  });
}

export function useAdminOrderRefundQuery(orderNo: string | null) {
  return useQuery({
    queryKey: queryKeys.adminOrderRefund(orderNo || ''),
    queryFn: () => adminRefundApi.getOrderRefund(orderNo as string),
    enabled: Boolean(orderNo),
  });
}

export function useRefundOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderNo, command }: { orderNo: string; command: RefundCommand }) =>
      adminRefundApi.refundOrder(orderNo, command),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderRefund(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'finance'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
    },
  });
}

export function useAdminTicketDetailQuery(ticketId: number | null) {
  return useQuery({
    queryKey: queryKeys.adminTicket(ticketId || 0),
    queryFn: () => adminApi.getTicket(ticketId || 0),
    enabled: Boolean(ticketId && ticketId > 0),
  });
}

export function useReplyAdminTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      revision,
      content,
      status = 'admin_replied',
    }: {
      id: number;
      revision: number;
      content: string;
      status?: 'admin_replied' | 'resolved' | 'closed';
    }) => adminApi.replyTicket(id, revision, content, status),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminTicket(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.adminTickets() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useUpdateAdminTicketStatusMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revision, status }: { id: number; revision: number; status: 'resolved' | 'closed' }) =>
      adminApi.updateTicketStatus(id, revision, status),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminTicket(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.adminTickets() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useResendAdminOrderEmailMutation() {
  return useMutation({
    mutationFn: (orderNo: string) => adminApi.resendOrderEmail(orderNo),
  });
}

export function useAdminCardLookupMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (q: string) => adminRiskApi.lookupCards(q),
  });
}

export function useAdminResetMemberPasswordMutation() {
  return useMutation({
    mutationFn: ({ userId, newPassword }: { userId: number; newPassword: string }) =>
      adminRiskApi.resetMemberPassword(userId, newPassword),
  });
}

// ============================================================================
// 工单上游一键换新与重发邮件
// ============================================================================

export function useReplaceTicketViaUpstreamMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      ticketId,
      payload,
    }: {
      ticketId: number;
      payload: Parameters<typeof upstreamApi.replaceTicketViaUpstream>[1];
    }) => upstreamApi.replaceTicketViaUpstream(ticketId, payload),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminTicket(vars.ticketId) });
      void qc.invalidateQueries({ queryKey: queryKeys.adminTickets() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
    },
  });
}

export function useRetryReplacementEmailMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ticketId: number) => upstreamApi.retryReplacementEmail(ticketId),
    onSuccess: (_res, ticketId) => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminTicket(ticketId) });
      void qc.invalidateQueries({ queryKey: queryKeys.adminTickets() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

// ============================================================================
// 主站公告、下线弹窗历史与帮助文档
// ============================================================================

export function useCreateAdminAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createAnnouncement>[0]) =>
      adminApi.createAnnouncement(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminAnnouncements() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useUpdateAdminAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: Parameters<typeof adminApi.updateAnnouncement>[1];
    }) => adminApi.updateAnnouncement(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminAnnouncements() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useDeleteAdminAnnouncementMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteAnnouncement(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminAnnouncements() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useDeleteAdminDownlinePopupHistoryMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (historyId: string) => adminApi.deleteDownlinePopupHistory(historyId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useCreateAdminHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createHelp>[0]) => adminApi.createHelp(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminHelp() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

export function useUpdateAdminHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof adminApi.updateHelp>[1] }) =>
      adminApi.updateHelp(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminHelp() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

export function useDeleteAdminHelpMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteHelp(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminHelp() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: false, help: true });
    },
  });
}

// ============================================================================
// 营销工具（优惠券 / 余额充值 CDK）
// ============================================================================

export function useCreateAdminCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.createCoupon>[0]) => adminApi.createCoupon(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCoupons() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useToggleAdminCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: number }) => adminApi.toggleCoupon(id, isActive),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCoupons() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useDeleteAdminCouponMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteCoupon(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCoupons() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useGenerateAdminCdksMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (payload: Parameters<typeof adminApi.generateCdks>[0]) => adminApi.generateCdks(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCdks() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useDeleteAdminCdkMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => adminApi.deleteCdk(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminCdks() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

// ============================================================================
// SaaS 域名池配置、代理提现审核与运营告警通知
// ============================================================================

export function useUpdateAdminSaasConfigMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.updateSaasConfig>[0]) =>
      adminApi.updateSaasConfig(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.adminSaasPolicy() });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useReviewAdminWithdrawalMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      withdrawalId,
      payload,
    }: {
      withdrawalId: number;
      payload: Parameters<typeof adminApi.reviewWithdrawal>[1];
    }) => adminApi.reviewWithdrawal(withdrawalId, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'finance'] });
      void qc.invalidateQueries({ queryKey: queryKeys.agentWithdrawals() });
      void qc.invalidateQueries({ queryKey: queryKeys.agentMe() });
    },
  });
}

export function useUpdateAdminNotifyConfigMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof adminApi.updateNotifyConfig>[0]) =>
      adminApi.updateNotifyConfig(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useTestAdminNotifyMutation() {
  return useMutation({
    mutationFn: () => adminApi.testNotify(),
  });
}
