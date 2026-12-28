import { z } from 'zod';
import { api } from '../../../shop';
import { ok, post } from './branch';
import { session } from './orders.api';

const product = { sku: z.uuid(), title: z.string(), cents: z.string() };
const path = '/branches/prepurchases';
export const prepurchases = () =>
  api(
    z.object({
      sources: z.array(z.object({ ...product, enabled: z.boolean(), units: z.int() })),
      targets: z.array(z.object({ ...product, branch: z.uuid(), slug: z.string() })),
      receipts: z.array(
        z.object({
          id: z.uuid(),
          quantity: z.int(),
          cents: z.string(),
          branch: z.uuid(),
          sku: z.uuid(),
          source: z.uuid(),
        })
      ),
    }),
    session(),
    path
  );

export const policy = (sku: string, enabled: boolean) =>
  api(ok, session(), `${path}/policy`, post({ sku, enabled }));
const draft = z.strictObject({
  requestId: z.uuid(),
  source: z.uuid(),
  sku: z.uuid(),
  branch: z.uuid(),
  quantity: z.int().min(1).max(500),
  cents: z.string().regex(/^[1-9]\d{0,11}$/),
});
export type Procurement = z.infer<typeof draft>;
export function pendingStock(branch?: string) {
  if (!branch) return;
  try {
    const stored = sessionStorage.getItem(`prepurchase:${branch}`);
    const data = stored && draft.parse(JSON.parse(stored));
    if (data && data.branch === branch) return data;
  } catch {
    return;
  }
}
export function rememberStock(input: Procurement, done = false) {
  const key = `prepurchase:${input.branch}`;
  if (done) {
    if (pendingStock(input.branch)?.requestId === input.requestId) sessionStorage.removeItem(key);
  } else sessionStorage.setItem(key, JSON.stringify(input));
}
export const purchaseStock = (input: Procurement) =>
  api(z.object({ id: z.uuid() }), session(), path, post(input));
