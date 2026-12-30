import { z } from 'zod';
import { cartPlan } from '../../../../../packages/contracts/payment-policy';
import { api } from '../../../shop';
import type { CartItem } from '../lib/cart';
import { cartPayment } from './direct-payment';
import { guestReceipts } from './guest-checkout';
import { session } from './orders.api';
export function checkoutPlan(skus: string[], signal: AbortSignal) {
  return api(cartPlan, session(), `/checkout/cart-plan?skus=${skus.join(',')}`, { signal });
}

export function cartToken(member: boolean, slug: string, row: CartItem) {
  if (member) return session();
  const token = guestReceipts().find(
    (g) => g.slug === slug && g.sku === row.sku && g.requestId === row.requestId
  )?.token;
  if (!token) throw new Error('NOT_FOUND');
  return token;
}
export async function cartStatus(member: boolean, slug: string, rows: CartItem[], signal: AbortSignal) {
  const states = new Map<string, Awaited<ReturnType<typeof inspect>>>();
  for (const row of rows) {
    if (signal.aborted) break;
    if (!row.requestId) continue;
    try {
      states.set(row.requestId, await inspect(member, slug, row, row.requestId, signal));
    } catch {
      states.set(row.requestId, { state: 'unknown' });
    }
  }
  return states;
}
async function inspect(member: boolean, slug: string, row: CartItem, id: string, signal: AbortSignal) {
  const token = cartToken(member, slug, row);
  const sale = await cartPayment(token, id, signal);
  if (!sale) {
    if (member) {
      const result = await api(
        z.object({ order: z.object({ sku: z.uuid() }).nullable() }),
        token,
        `/orders/request/${id}`,
        { signal }
      );
      if (result.order?.sku === row.sku) return { state: 'paid' } as const;
    }
    return { state: 'missing' } as const;
  }
  if (sale.state === 'paid' && sale.orderId) return { state: 'paid' } as const;
  if (sale.payments.some((p) => p.state !== 'pending')) return { state: 'unknown' } as const;
  if (sale.state === 'expired' || sale.state === 'cancelled') return { state: 'release' } as const;
  if (sale.state !== 'pending') return { state: 'unknown' } as const;
  return { state: 'pending', sale } as const;
}

export function payWalletCart(
  items: { sku: string; requestId: string; expectedCents: string; instant: boolean }[]
) {
  return api(z.object({ orders: z.array(z.uuid()), total: z.string() }), session(), '/orders/cart', {
    method: 'POST',
    body: JSON.stringify({ id: crypto.randomUUID(), items }),
  });
}
