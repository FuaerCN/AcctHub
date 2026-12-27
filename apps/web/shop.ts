import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { z } from 'zod';
import { catalog, type Offer, type Order, order } from '../../packages/contracts/store.ts';
export type Action =
  | { kind: 'buy'; item: Offer; requestId: string }
  | { kind: 'claim' | 'refund'; item: Order };

const errors = [
  'SOLD_OUT',
  'REQUEST_CHANGED',
  'PRICE_CHANGED',
  'ORDER_FINAL',
  'INSUFFICIENT',
  'UNAUTHORIZED',
  'INVALID',
] as const;
type Issue = (typeof errors)[number] | 'INTERNAL';

async function api<T>(schema: z.ZodType<T>, session: string, path: string, init?: RequestInit): Promise<T> {
  try {
    const response = await fetch(`/api${path}`, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${session}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
    });
    const result = await response.json();
    if (!response.ok) {
      const { code } = z.object({ code: z.string() }).parse(result);
      if (response.status >= 500) throw new Error('INTERNAL');
      throw new Error(code === 'NOT_FOUND' ? 'ORDER_FINAL' : code);
    }
    return schema.parse(result);
  } catch (error) {
    if (error instanceof Error && errors.some((code) => code === error.message)) throw error;
    throw new Error('INTERNAL');
  }
}

export const issue = (error: Error): Issue => errors.find((code) => code === error.message) ?? 'INTERNAL';

export function useShop(session: string) {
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
    mutationFn: (cmd: Action) =>
      cmd.kind === 'buy'
        ? api(order, session, '/orders', {
            method: 'POST',
            body: JSON.stringify({
              sku: cmd.item.sku,
              requestId: cmd.requestId,
              expectedCents: cmd.item.price,
            }),
          })
        : api(order, session, `/orders/${encodeURIComponent(cmd.item.id)}/${cmd.kind}`, { method: 'POST' }),
    onSettled: () => client.invalidateQueries({ queryKey: ['store'] }),
  });
  return { store, action };
}
