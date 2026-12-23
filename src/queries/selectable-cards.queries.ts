/**
 * 前台商城商品自选卡密/选号纯轻量查询 Hook（零管理端/代理端 API 与 Zod 运行时依赖）
 */

import { useQuery } from '@tanstack/react-query';
import { extensionsApi } from '../api/extensions.api';
import { getCurrentHostScope } from '../api/http';

export const selectableCardsQueryKey = (productId: number, specId: string) =>
  ['storefront', 'selectable-cards', getCurrentHostScope(), productId, specId] as const;

export function useSelectableCardsQuery(productId: number, specId: string, enabled: boolean) {
  return useQuery({
    queryKey: selectableCardsQueryKey(productId, specId),
    queryFn: () => extensionsApi.listSelectableCards(String(productId), specId),
    enabled,
    staleTime: 15_000,
  });
}
