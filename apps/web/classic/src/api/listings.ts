import { z } from 'zod';
import { api } from '../../../shop';
import { branchSession, ok, post } from './branch';
import { session } from './orders.api';

const path = '/manage/listings';
const reason = z.enum([
  'unavailable',
  'review',
  'loss',
  'source',
  'emptyStock',
  'recount',
  'nearExpiry',
  'capital',
  'file',
  'payment',
]);
const readiness = z.object({
  status: z.enum(['ready', 'risk', 'stop']),
  reasons: z.array(reason),
  warnings: z.array(reason),
  held: z.int(),
  expiring: z.int(),
  stock: z.int(),
  capacity: z.int(),
  guest: z.boolean(),
  instant: z.boolean(),
  fee: z.string(),
});
const policy = z.object({
  branch: z.uuid(),
  slug: z.string(),
  version: z.int(),
  mode: z.enum(['first', 'material', 'auto', 'blocked']),
});
const data = z.object({
  policies: z.array(policy),
  pending: z.array(
    z.object({
      branch: z.uuid(),
      slug: z.string(),
      sku: z.uuid(),
      version: z.int(),
      title: z.string(),
      price: z.string(),
      cover: z.string(),
      description: z.string(),
      category: z.string(),
      family: z.string(),
      variant: z.string(),
      kind: z.enum(['card', 'license']),
      instant: z.boolean(),
      days: z.int(),
      warranty: z.int(),
    })
  ),
  items: z.array(
    z.object({
      sku: z.uuid(),
      title: z.string(),
      version: z.int(),
      archived: z.boolean(),
      published: z.boolean(),
      state: z.enum(['draft', 'pending', 'approved', 'rejected', 'blocked']),
      note: z.string().nullable(),
    })
  ),
});
type Command =
  | Omit<z.infer<typeof policy>, 'slug'>
  | { branch: string; sku: string; version: number; approve: boolean; note: string };
export function listingDesk(branch: boolean) {
  const token = branch ? branchSession : session;
  return {
    readiness: (sku: string, signal: AbortSignal) =>
      api(readiness, token(), `${path}/${sku}/readiness`, { signal }),
    read: () => api(data, token(), path),
    save: (input: Command) => api(ok, token(), path, post(input)),
    copy: (sku: string, version: number, title: string) =>
      api(z.object({ sku: z.uuid() }), token(), `${path}/copy`, post({ sku, version, title })),
  };
}
