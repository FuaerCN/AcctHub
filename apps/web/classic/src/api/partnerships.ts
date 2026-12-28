import { z } from 'zod';
import { api } from '../../../shop';
import { branchSession, ok, post } from './branch';
import { session } from './orders.api';

const path = '/partnerships';
const amount = z.string().regex(/^\d+$/);
const product = {
  title: z.string(),
  category: z.string(),
  warranty: z.int(),
};
const view = z.object({
  shop: z.string(),
  balance: amount,
  products: z.array(
    z.object({
      ...product,
      sku: z.uuid(),
      price: amount,
      cost: amount,
      available: z.int(),
    })
  ),
  orders: z.array(
    z.object({
      id: z.uuid(),
      version: z.int(),
      title: z.string(),
      partner: z.string(),
      cents: amount,
      incoming: z.boolean(),
      requested: z.boolean(),
      returned: z.boolean().nullable(),
    })
  ),
  contracts: z.array(
    z.object({
      ...product,
      id: z.uuid(),
      version: z.int(),
      supplier: z.string(),
      retailer: z.string(),
      source: z.uuid(),
      sku: z.uuid().nullable(),
      cents: amount,
      units: z.int(),
      used: z.int(),
      stock: z.int(),
      depth: z.int(),
      expires: z.string(),
      terms: z.string(),
      state: z.enum(['pending', 'active', 'ended']),
      listingState: z.enum(['published', 'approved', 'rejected', 'blocked', 'pending', 'draft']).nullable(),
      incoming: z.boolean(),
    })
  ),
});
export type Market = z.infer<typeof view>;
export type Contract = Market['contracts'][number];
export type Invitation = {
  retailer: string;
  source: string;
  cents: string;
  units: number;
  depth: number;
  expires: string;
  terms: string;
};
export function partnerships(branch: boolean) {
  const token = branch ? branchSession : session;
  return {
    read: (signal: AbortSignal) => api(view, token(), path, { signal }),
    refund: (id: string, action: 'request' | 'approve' | 'reject') =>
      api(ok, token(), `${path}/${id}/return`, post({ action })),
    invite: (input: Invitation) => api(ok, token(), path, post(input)),
    accept: (r: Contract, title: string, price: string) =>
      api(ok, token(), `${path}/${r.id}/accept`, post({ version: r.version, title, price })),
    end: (r: Contract) => api(ok, token(), `${path}/${r.id}/end`, post({ version: r.version })),
  };
}
