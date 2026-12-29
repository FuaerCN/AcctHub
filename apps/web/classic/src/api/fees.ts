import { z } from 'zod';
import { api } from '../../../shop';
import { ok, post } from './branch';
import { session } from './orders.api';

const plan = z.string().nullable();
const rule = z.object({
  branch: z.uuid().nullable(),
  sku: z.uuid().nullable(),
  plan,
  fixed: z.string(),
  bps: z.int(),
  cap: z.string().nullable(),
  productLimit: z.int().nullable().optional(),
  staffLimit: z.int().nullable().optional(),
  allowUpstream: z.boolean().optional(),
  revision: z.int(),
  enabled: z.boolean(),
});
const settings = z.object({
  rules: z.array(rule),
  shops: z.array(z.object({ branch: z.uuid(), slug: z.string(), plan })),
  items: z.array(z.object({ branch: z.uuid(), sku: z.uuid(), title: z.string() })),
});

export type FeeRule = z.infer<typeof rule>;
export const feeSettings = () => api(settings, session(), '/branches/fees');
export const saveFeeRule = (input: FeeRule) => api(ok, session(), '/branches/fees', post(input));
export const assignPlan = (branch: string, plan: string | null) =>
  api(ok, session(), '/branches/plan', post({ branch, plan }));
