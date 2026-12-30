import { z } from 'zod';
import { api } from '../../../shop';
import { branchSession, ok, post } from './branch';
import { session } from './orders.api';

const path = '/partnerships';
const signed = z.string().regex(/^-?\d+$/);
const economy = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  sales: signed,
  reversed: signed,
  feeIncome: signed,
  tierIncome: signed,
  merchandise: signed,
  processing: signed,
  fees: signed,
  commission: signed,
  marketing: signed,
  support: signed,
  profit: signed,
  topups: signed,
  returns: signed,
  payouts: signed,
  procurement: signed,
  available: signed,
  frozen: signed,
  feeHold: signed,
  receivable: signed,
  payable: signed,
  gap: signed,
  affected: z.int(),
});
const amount = z.string().regex(/^\d+$/);
const product = {
  title: z.string(),
  category: z.string(),
  warranty: z.int(),
};
const pair = {
  debtor: z.uuid(),
  creditor: z.uuid(),
  partner: z.string(),
  outgoing: z.boolean(),
  cents: amount,
};
export type TransferCommand =
  | { action: 'record'; debtor: string; creditor: string; cents: string; reference: string }
  | { action: 'confirm' | 'decline'; id: string };
const copy = z.object({
  title: z.string(),
  category: z.string(),
  cover: z.string(),
  description: z.string(),
  priority: z.number(),
  revision: z.int(),
});
export type SyncField = 'title' | 'category' | 'description' | 'cover' | 'priority';
const view = z.object({
  shop: z.string(),
  dues: z.array(z.object({ ...pair, blocked: z.boolean() })),
  transfers: z.array(
    z.object({
      ...pair,
      id: z.uuid(),
      reference: z.string(),
      accepted: z.boolean().nullable(),
      created: z.string(),
    })
  ),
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
      eligible: z.boolean().nullable(),
      overdue: z.boolean(),
      requested: z.boolean(),
      remaining: z.string(),
      revision: z.int(),
      amount: amount.nullable(),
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
      adjustment: z
        .object({
          id: z.uuid(),
          cents: amount,
          starts: z.string().nullable(),
          spread: z.string().nullable(),
          state: z.enum(['pending', 'scheduled']),
        })
        .nullable(),
      depth: z.int(),
      expires: z.string(),
      responseHours: z.int(),
      refundDays: z.int(),
      settlementDays: z.int(),
      extraDays: z.int(),
      terms: z.string(),
      state: z.enum(['pending', 'active', 'ended']),
      preview: z.object({ follows: z.array(z.string()), local: copy, source: copy }).nullable(),
      listingState: z.enum(['published', 'approved', 'rejected', 'blocked', 'pending', 'draft']).nullable(),
      incoming: z.boolean(),
    })
  ),
});
export type Market = z.infer<typeof view>;
export type Contract = Market['contracts'][number];
export type PriceDecision =
  | { action: 'quote'; starts: string | null; prior: string; cents: string }
  | { action: 'approve' | 'cancel'; id: string };
export type Invitation = {
  retailer: string;
  source: string;
  cents: string;
  units: number;
  depth: number;
  expires: string;
  responseHours: number;
  refundDays: number;
  settlementDays: number;
  terms: string;
};
export function partnerships(branch: boolean) {
  const token = branch ? branchSession : session;
  return {
    sync: (r: Contract, field: SyncField, follow?: boolean) =>
      api(
        ok,
        token(),
        `${path}/${r.id}/sync`,
        post({
          version: r.version,
          field,
          follow,
          source: r.preview?.source.revision,
          local: r.preview?.local.revision,
        })
      ),
    settle: (cmd: TransferCommand) => api(ok, token(), `${path}/settle`, post(cmd)),
    read: (signal: AbortSignal) => api(view, token(), path, { signal }),
    economy: (days: number, signal: AbortSignal) =>
      api(economy, token(), `${path}/economy?days=${days}`, { signal }),
    refund: (id: string, action: 'request' | 'approve' | 'reject', revision: number, cents: string) =>
      api(ok, token(), `${path}/${id}/return`, post({ action, revision, cents })),
    invite: (input: Invitation) => api(ok, token(), path, post(input)),
    price: (row: Contract, input: PriceDecision) => api(ok, token(), `${path}/${row.id}/price`, post(input)),
    accept: (r: Contract, title: string, price: string, extraDays: number) =>
      api(ok, token(), `${path}/${r.id}/accept`, post({ version: r.version, title, price, extraDays })),
    end: (r: Contract) => api(ok, token(), `${path}/${r.id}/end`, post({ version: r.version })),
  };
}
