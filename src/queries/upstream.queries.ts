/**
 * 上游供应链、SKU 路由绑定与采购账本 TanStack Query v5 Hooks
 */

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { upstreamApi } from '../api/upstream.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import {
  useUpstreamBindingsQuery,
  useUpstreamItemsQuery,
  useUpstreamLedgerQuery,
  useUpstreamSourcesQuery,
} from './admin.queries';
import { useManualFulfillOrderMutation } from './admin-ops.queries';
import { queryKeys } from './query-keys';

export {
  useManualFulfillOrderMutation,
  useUpstreamBindingsQuery,
  useUpstreamItemsQuery,
  useUpstreamLedgerQuery,
  useUpstreamSourcesQuery,
};

export function useCreateUpstreamSourceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      payload,
      creationKey,
    }: {
      payload: Parameters<typeof upstreamApi.createSource>[0];
      creationKey: string;
    }) => upstreamApi.createSource(payload, creationKey),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
    },
  });
}

export function useUpdateUpstreamSourceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof upstreamApi.updateSource>[1] }) =>
      upstreamApi.updateSource(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
    },
  });
}

export function useDeleteUpstreamSourceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => upstreamApi.deleteSource(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
    },
  });
}

export function useTestUpstreamSourceMutation() {
  return useMutation({
    mutationFn: (id: number) => upstreamApi.testSource(id),
  });
}

export function useCheckUpstreamBalanceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => upstreamApi.checkBalance(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
    },
  });
}

export function useSyncUpstreamSourceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => upstreamApi.syncSource(id),
    onSuccess: (_res, id) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamItems(id) });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useUpdateUpstreamItemMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      itemId,
      payload,
    }: {
      itemId: number;
      payload: Parameters<typeof upstreamApi.updateItem>[1];
    }) => upstreamApi.updateItem(itemId, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'items'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useSaveUpstreamBindingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: Parameters<typeof upstreamApi.saveBinding>[0]) => upstreamApi.saveBinding(payload),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamBindings(vars.product_id) });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useUpdateUpstreamBindingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      bindingId,
      productId,
      payload,
    }: {
      bindingId: number;
      productId: number;
      payload: Parameters<typeof upstreamApi.updateBinding>[2];
    }) => upstreamApi.updateBinding(bindingId, productId, payload),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamBindings(vars.productId) });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function useDeleteUpstreamBindingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bindingId, productId }: { bindingId: number; productId: number }) =>
      upstreamApi.deleteBinding(bindingId, productId),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamBindings(vars.productId) });
      void qc.invalidateQueries({ queryKey: ['admin', 'upstreams', 'bindings'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function usePullUpstreamCardsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bindingId, quantity }: { bindingId: number; quantity: number }) =>
      upstreamApi.pullCards(bindingId, quantity),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamSources() });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
      void qc.invalidateQueries({ queryKey: ['admin', 'cards'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
    },
  });
}

export function usePollUpstreamOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (upOrderId: number) => upstreamApi.pollOrder(upOrderId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useRetryFailedUpstreamOrderMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderNo, sourceId }: { orderNo: string; sourceId?: number }) =>
      upstreamApi.retryFailedOrder(orderNo, sourceId),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
  });
}

export function useRefundFailedOrderToBalanceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderNo, walletCompensation }: { orderNo: string; walletCompensation: boolean }) =>
      upstreamApi.refundFailedOrderToBalance(orderNo, walletCompensation),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamLedger() });
      void qc.invalidateQueries({ queryKey: queryKeys.adminOrderDetail(vars.orderNo) });
      void qc.invalidateQueries({ queryKey: ['admin', 'orders-search'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'finance'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
    },
  });
}
