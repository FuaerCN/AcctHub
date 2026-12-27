import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { z } from 'zod';
import { catalog, command, type Offer, type Order, order } from '../../packages/contracts/store.ts';
export type Action =
  | {
      kind: 'buy';
      item: Offer;
      requestId: string;
      coupon?: string;
      promoCents?: string;
      expectedCents?: string;
    }
  | { kind: 'claim' | 'refund'; item: Order };

// 仅保留普通购买的确认信息，不记录会话、卡密或领取结果。
const pendingBuy = command.extend({ title: z.string(), kind: z.enum(['license', 'card']) });
export function pendingOrder(key: string): Action | undefined {
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return;
    const { title, kind, sku, expectedCents, requestId, coupon, promoCents } = pendingBuy.parse(
      JSON.parse(stored)
    );
    return {
      kind: 'buy',
      item: { sku, title, kind, price: expectedCents, available: 0 },
      requestId,
      coupon,
      promoCents,
      expectedCents,
    };
  } catch {
    return;
  }
}

const errors = [
  'BELOW_COST',
  'SOLD_OUT',
  'REQUEST_CHANGED',
  'PRICE_CHANGED',
  'ORDER_FINAL',
  'INSUFFICIENT',
  'UNAUTHORIZED',
  'INVALID',
  'CONFLICT',
  'UNAVAILABLE',
  'STALE',
  'PAUSED',
  'DUPLICATE',
  'NOT_FOUND',
  'FULFILLMENT_LIMIT',
  'REVIEW_REQUIRED',
  'RATE_LIMITED',
  'FORBIDDEN',
] as const;
type Issue = (typeof errors)[number] | 'INTERNAL';

export async function api<T>(
  schema: z.ZodType<T>,
  session: string,
  path: string,
  init?: RequestInit
): Promise<T> {
  try {
    const response = await fetch(`/api${path}`, {
      cache: 'no-store',
      headers: {
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
    });
    const result = await response.json();
    if (!response.ok) {
      const { code } = z.object({ code: z.string() }).parse(result);
      if (response.status >= 500) throw new Error('INTERNAL');
      throw new Error(code);
    }
    return schema.parse(result);
  } catch (error) {
    if (error instanceof RangeError) throw new Error('INVALID');
    if (error instanceof Error && errors.some((code) => code === error.message)) throw error;
    throw new Error('INTERNAL');
  }
}

export const issue = (error: Error): Issue => errors.find((code) => code === error.message) ?? 'INTERNAL';

export function useShop(session: string, key: string) {
  const client = useQueryClient();
  const store = useQuery({
    queryKey: ['store'],
    queryFn: ({ signal }) => api(catalog, session, '/store', { signal }),
    networkMode: 'always',
    retry: false,
  });
  const action = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (cmd: Action) => {
      if (cmd.kind !== 'buy')
        return api(order, session, `/orders/${encodeURIComponent(cmd.item.id)}/${cmd.kind}`, {
          method: 'POST',
        });
      const body = {
        sku: cmd.item.sku,
        requestId: cmd.requestId,
        expectedCents: cmd.expectedCents ?? cmd.item.price,
        coupon: cmd.coupon,
        promoCents: cmd.promoCents,
      };
      const saved = JSON.stringify({ ...body, title: cmd.item.title, kind: cmd.item.kind });
      sessionStorage.setItem(key, saved);
      try {
        const result = await api(order, session, '/orders', { method: 'POST', body: JSON.stringify(body) });
        if (sessionStorage.getItem(key) === saved) sessionStorage.removeItem(key);
        return result;
      } catch (error) {
        if (
          error instanceof Error &&
          !['INTERNAL', 'UNAUTHORIZED', 'RATE_LIMITED'].includes(issue(error)) &&
          sessionStorage.getItem(key) === saved
        )
          sessionStorage.removeItem(key);
        throw error;
      }
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['store'] }),
        client.invalidateQueries({ queryKey: ['orders'] }),
      ]),
  });
  return {
    store,
    action,
    refresh: () =>
      Promise.all([
        store.refetch(),
        client.invalidateQueries({ queryKey: ['orders'] }),
        client.invalidateQueries({ queryKey: ['groups'] }),
      ]),
  };
}
