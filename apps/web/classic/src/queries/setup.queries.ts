/**
 * 系统冷启动初始化向导 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SetupInitializeInput } from '../../shared/index';
import { setupApi } from '../api/setup.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { queryKeys } from './query-keys';

export function useSetupStatusQuery(enabled = true, retry: boolean | number = false) {
  return useQuery({
    queryKey: queryKeys.setupStatus(),
    queryFn: () => setupApi.status(),
    enabled,
    retry,
  });
}

export function useInitializeSetupMutation() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (payload: SetupInitializeInput) => setupApi.initialize(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.setupStatus() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: true });
    },
  });
}
