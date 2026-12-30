import { z } from 'zod';
import { MAX_CENTS } from '../money/index.ts';
import { priceKinds } from '../money/pricing.ts';
import { formAnswers } from './forms.ts';

const cents = z
  .string()
  .regex(/^\d{1,19}$/)
  .pipe(z.string().refine((s) => BigInt(s) <= MAX_CENTS));
const positiveCents = cents.refine((value) => !value.startsWith('0'));
const product = z.object({
  kind: z.enum(['license', 'card']),
  sku: z.uuid(),
  title: z.string(),
  price: cents,
});
const offer = product.extend({
  collector: z
    .object({
      providers: z.array(z.enum(['alipay', 'epay'])).optional(),
      standby: z.boolean().optional(),
      id: z.uuid(),
      name: z.string(),
    })
    .nullish(),
  instant: z.boolean().optional(),
  warrantyDays: z.number().optional(),
  hasForm: z.boolean().optional(),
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
  cover: z.string().optional(),
  description: z.string().optional(),
  available: z.number().int().nonnegative(),
});
export const priceSnapshot = z.object({
  kind: z.enum(priceKinds),
  retail: cents,
  discount: cents,
  premium: cents,
});
export const pricePreview = z.object({ price: cents, pricing: priceSnapshot });
export const order = product.extend({
  createdAt: z.string().optional(),
  finishedAt: z.string().nullish(),
  warrantyDays: z.number().optional(),
  external: z
    .object({ provider: z.enum(['stripe', 'alipay', 'epay', 'usdt']), cents: positiveCents })
    .nullish(),
  pricing: priceSnapshot.nullish(),
  id: z.uuid(),
  promoCents: cents.optional(),
  reviewPending: z.boolean().optional(),
  group_id: z.uuid().nullable().optional(),
  state: z.enum(['reserved', 'claimed', 'refunded', 'revoked', 'forming']),
});
export const checkout = product.omit({ price: true }).extend({
  collector: z.uuid().nullish(),
  walletHeld: cents.optional(),
  requestId: z.uuid(),
  expectedCents: cents,
  promoCents: cents.nullable(),
  retail: cents.nullable(),
  discount: cents,
  coupon: z.string().nullable(),
  expiresAt: z.coerce.date(),
  secondsLeft: z.number().int().nonnegative(),
  instant: z.boolean(),
  warrantyDays: z.number().int(),
});
export const catalog = z.object({
  selections: z.array(product.extend({ kind: z.literal('card'), available: z.int().min(0).max(100) })),
  checkout: checkout.nullable(),
  due: z.number().int().nonnegative(),
  balance: cents,
  promoBalance: cents,
  offers: z.array(offer),
  orders: z.array(order),
});
export type Offer = z.infer<typeof offer>;
export type Order = z.infer<typeof order>;
export const uuid = z.uuid().toLowerCase();
export const coupon = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{4,32}$/);

export const command = z.strictObject({
  collector: uuid.optional(),
  acceptStandby: z.literal(true).optional(),
  instant: z.boolean().optional(),
  form: formAnswers.optional(),
  sku: uuid,
  requestId: uuid,
  coupon: coupon.optional(),
  promoCents: positiveCents.optional(),
  expectedCents: positiveCents,
});
export type BuyCommand = z.infer<typeof command>;
