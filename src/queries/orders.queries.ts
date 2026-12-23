/**
 * 下单、查单与异步收银台核单 TanStack Query v5 Hooks
 */

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { getCurrentHostScope } from '../api/http';
import { ordersApi } from '../api/orders.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useOrderHistoryInfiniteQuery(userId?: number | null, enabled = true) {
  const hostScope = getCurrentHostScope();
  return useInfiniteQuery({
    queryKey: queryKeys.orderHistory(hostScope, userId),
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => ordersApi.lookupOrders({ cursor: pageParam }),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: Boolean(userId) && enabled,
  });
}

export function useLookupOrdersMutation() {
  return useMutation({
    mutationFn: (payload: { q?: string; password?: string; cursor?: number; turnstile_token?: string }) =>
      ordersApi.lookupOrders(payload),
  });
}

export function useCreateOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof ordersApi.createOrder>[0]) => ordersApi.createOrder(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['account'] });
      void qc.invalidateQueries({ queryKey: ['orders', 'history'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
    },
  });
}

export function useRecoverCheckoutMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proof: { idempotency_key: string; checkout_secret: string }) =>
      ordersApi.recoverCheckout(proof),
    onSuccess: (res) => {
      if (res.found) {
        void qc.invalidateQueries({ queryKey: ['account'] });
        void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
      }
    },
  });
}

export function useCheckPaymentIntentMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ intentNo, viewToken }: { intentNo: string; viewToken?: string }) =>
      ordersApi.checkPaymentIntent(intentNo, viewToken),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.paymentIntent(vars.intentNo, vars.viewToken) });
    },
  });
}

export function useSimulateSandboxPayMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (intentNo: string) => {
      if (!ordersApi.simulateSandboxPay) {
        return Promise.reject(new Error('Sandbox simulate pay is disabled'));
      }
      return ordersApi.simulateSandboxPay(intentNo);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['payment'] });
      void qc.invalidateQueries({ queryKey: ['account'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
    },
  });
}
