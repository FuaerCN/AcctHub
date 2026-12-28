/**
 * 会员中心与 2FA 保险箱 TanStack Query v5 Hooks
 */

import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { AccountAffiliateQuery } from '../../shared/contracts/account.contract';
import type { BatchTotpVaultInput, CreateTotpVaultInput } from '../../shared/index';
import { accountApi } from '../api/account.api';
import { getCurrentHostScope } from '../api/http';
import { usePrivateSessionScope } from '../app/PrivateSession';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useAccountSummaryQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.accountSummary(),
    queryFn: () => accountApi.summary(),
    enabled,
  });
}

export function useAccountAffiliateQuery(enabled: boolean, page: AccountAffiliateQuery) {
  const scope = usePrivateSessionScope();
  const host = getCurrentHostScope();
  return useQuery({
    queryKey: queryKeys.accountAffiliate(page, host, scope),
    queryFn: () => accountApi.affiliate(page),
    enabled,
    placeholderData: keepPreviousData,
    refetchOnMount: 'always',
  });
}

export function useAccountRechargeIntentMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: accountApi.createRechargeIntent,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account'] });
    },
  });
}

export function useRedeemCdkMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { code: string; turnstile_token?: string }) =>
      accountApi.redeemCdk(input.code, input.turnstile_token),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: false });
    },
  });
}

export function useAccountOrdersQuery(enabled: boolean) {
  const scope = usePrivateSessionScope();
  return useInfiniteQuery({
    queryKey: [...queryKeys.accountOrders(), scope],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => accountApi.orders(pageParam),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled,
  });
}

export function useAccountTransactionsQuery(type: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.accountTransactions(type),
    queryFn: () => accountApi.transactions(type),
    enabled,
  });
}

export function useAccountTicketsQuery(enabled: boolean, page = 1) {
  return useQuery({
    queryKey: [...queryKeys.accountTickets(), page],
    queryFn: () => accountApi.listTickets(page),
    enabled,
  });
}

export function useAccountTicketDetailQuery(ticketId: number | null) {
  return useQuery({
    queryKey: queryKeys.accountTicket(ticketId || 0),
    queryFn: () => accountApi.getTicket(ticketId || 0),
    enabled: Boolean(ticketId),
  });
}

export function useCreateTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: { order_no?: string; category?: string; subject: string; content: string }) =>
      accountApi.createTicket(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.accountTickets() });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
    },
  });
}

export function useReplyTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revision, content }: { id: number; revision: number; content: string }) =>
      accountApi.replyTicket(id, revision, content),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.accountTicket(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.accountTickets() });
    },
  });
}

export function useCloseTicketMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revision }: { id: number; revision: number }) => accountApi.closeTicket(id, revision),
    onSuccess: (_res, { id }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.accountTicket(id) });
      void qc.invalidateQueries({ queryKey: queryKeys.accountTickets() });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
    },
  });
}

export function useAccountSecurityQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.accountSecurity(),
    queryFn: () => accountApi.security(),
    enabled,
  });
}

export function useUpdateProfileMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (displayName: string) => accountApi.updateProfile(displayName),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.accountSecurity() });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: false });
    },
  });
}

export function useUpdatePasswordMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      current_password,
      new_password,
      totp_code,
    }: {
      current_password: string;
      new_password: string;
      totp_code?: string;
    }) => accountApi.updatePassword(current_password, new_password, totp_code),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.accountSecurity() });
    },
  });
}

export function useTotpVaultQuery(enabled: boolean) {
  const scope = usePrivateSessionScope();
  return useQuery({
    queryKey: queryKeys.totpVault(scope),
    gcTime: 0,
    queryFn: ({ signal }) => accountApi.totpVaultList(signal),
    enabled,
  });
}

export function useTotpVaultAddMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (payload: CreateTotpVaultInput) => accountApi.totpVaultAdd(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account', 'totp-vault'] });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
    },
  });
}

export function useTotpVaultBatchMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (items: BatchTotpVaultInput['items']) => accountApi.totpVaultBatch(items),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account', 'totp-vault'] });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
    },
  });
}

export function useTotpVaultDeleteMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => accountApi.totpVaultDelete(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account', 'totp-vault'] });
      void qc.invalidateQueries({ queryKey: queryKeys.accountSummary() });
    },
  });
}

export function useInvalidateAccount() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ['account'] });
}

/** 联动失效会员中心与外层商城用户信息、目录库存缓存 */
export function useInvalidateAccountQueries() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['account'] }),
      invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false }),
    ]);
}
