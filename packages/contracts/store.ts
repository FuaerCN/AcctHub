import { z } from 'zod';
import { MAX_CENTS } from '../money/index.ts';

const cents = z
  .string()
  .regex(/^\d{1,19}$/)
  .pipe(z.string().refine((s) => BigInt(s) <= MAX_CENTS));
const product = z.object({
  kind: z.enum(['license', 'card']),
  sku: z.uuid(),
  title: z.string(),
  price: cents,
});
const offer = product.extend({
  retail: cents.optional(),
  tags: z.array(z.string()).optional(),
  family: z.string().optional(),
  variant: z.string().optional(),
  featured: z.boolean().optional(),
  priority: z.number().optional(),
  serviceDays: z.number().optional(),
  translations: z
    .partialRecord(
      z.enum(['en', 'zh-CN', 'zh-TW', 'ko', 'ja']),
      z.object({ title: z.string(), category: z.string(), description: z.string() })
    )
    .optional(),
  category: z.string().optional(),
  description: z.string().optional(),
  available: z.number().int().nonnegative(),
});
export const order = product.extend({
  id: z.uuid(),
  promoCents: cents.optional(),
  reviewPending: z.boolean().optional(),
  group_id: z.uuid().nullable().optional(),
  state: z.enum(['reserved', 'claimed', 'refunded', 'revoked', 'forming']),
});
export const catalog = z.object({ balance: cents, offers: z.array(offer), orders: z.array(order) });
export type Offer = z.infer<typeof offer>;
export type Order = z.infer<typeof order>;
export const uuid = z.uuid().toLowerCase();
export const coupon = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{4,32}$/);
const positiveCents = cents.refine((value) => !value.startsWith('0'));
export const command = z.strictObject({
  sku: uuid,
  requestId: uuid,
  coupon: coupon.optional(),
  promoCents: positiveCents.optional(),
  expectedCents: positiveCents,
});
export type BuyCommand = z.infer<typeof command>;
