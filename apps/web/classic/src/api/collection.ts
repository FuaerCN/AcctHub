import { z } from 'zod';
import { api } from '../../../shop';
import { ok, post } from './branch';
import { session } from './orders.api';

const branch = z.uuid(),
  merchant = z.string().nullable();
const policy = z.object({
  shops: z.array(z.object({ branch, slug: z.string(), merchant })),
  items: z.array(z.object({ branch, sku: z.uuid(), title: z.string() })),
  rules: z.array(
    z.object({
      branch,
      sku: z.uuid().nullable(),
      merchant,
      revision: z.int().nonnegative(),
      standby: z.boolean(),
      inherit: z.boolean(),
    })
  ),
});
export type CollectionPolicy = z.infer<typeof policy>;
type Rule = CollectionPolicy['rules'][number];
const path = '/branches/collection';
export const collectionApi = {
  read: (signal: AbortSignal) => api(policy, session(), path, { signal }),
  save: ({ inherit, ...rule }: Rule) => api(ok, session(), path, post(inherit ? { ...rule, inherit } : rule)),
};
