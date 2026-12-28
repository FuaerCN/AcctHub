/**
 * 选号购买、管理员 2FA、业务出站 Webhook 与发信邮箱配置 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BusinessWebhookEvent } from '../../shared/contracts/extensions.contract';
import { adminApi } from '../api/admin.api';
import { agentApi } from '../api/agent.api';
import { extensionsApi } from '../api/extensions.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

import { selectableCardsQueryKey, useSelectableCardsQuery } from './selectable-cards.queries';

export { useSelectableCardsQuery };

export const extensionsQueryKeys = {
  selectableCards: selectableCardsQueryKey,
  admin2Fa: () => ['admin', '2fa-status'] as const,
  adminWebhooks: () => ['admin', 'webhooks'] as const,
};

export function useAdmin2FaStatusQuery() {
  return useQuery({
    queryKey: extensionsQueryKeys.admin2Fa(),
    queryFn: () => extensionsApi.getAdmin2FaStatus(),
  });
}

export function useSetupAdmin2FaMutation() {
  return useMutation({
    gcTime: 0,
    mutationFn: (password: string) => extensionsApi.setupAdmin2Fa(password),
  });
}

export function useEnableAdmin2FaMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (code: string) => extensionsApi.enableAdmin2Fa(code),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: extensionsQueryKeys.admin2Fa() });
    },
  });
}

export function useDisableAdmin2FaMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: ({ password, code }: { password: string; code: string }) =>
      extensionsApi.disableAdmin2Fa(password, code),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: extensionsQueryKeys.admin2Fa() });
    },
  });
}

export function useAdminWebhooksQuery() {
  return useQuery({
    queryKey: extensionsQueryKeys.adminWebhooks(),
    queryFn: () => extensionsApi.listWebhooks(),
  });
}

export function useCreateWebhookMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      name: string;
      url: string;
      secret?: string;
      events: BusinessWebhookEvent[];
      enabled?: boolean;
      allow_fulfill_override?: boolean;
    }) => extensionsApi.createWebhook(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: extensionsQueryKeys.adminWebhooks() });
    },
  });
}

export function useDeleteWebhookMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => extensionsApi.deleteWebhook(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: extensionsQueryKeys.adminWebhooks() });
    },
  });
}

export function useTestWebhookMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => extensionsApi.testWebhook(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: extensionsQueryKeys.adminWebhooks() });
    },
  });
}

export function useUpdateMailConfigMutation(mode: 'admin' | 'agent') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      mode === 'agent' ? agentApi.updateMailConfig(payload) : adminApi.updateMailConfig(payload),
    onSuccess: () => {
      void qc.invalidateQueries({
        queryKey: mode === 'agent' ? queryKeys.agentMailConfig() : queryKeys.adminMailConfig(),
      });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}

export function useSendTestMailMutation(mode: 'admin' | 'agent') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) =>
      mode === 'agent' ? agentApi.sendTestMail(email) : adminApi.sendTestMail(email),
    onSettled: () => {
      void qc.invalidateQueries({
        queryKey: mode === 'agent' ? queryKeys.agentMailConfig() : queryKeys.adminMailConfig(),
      });
    },
  });
}
