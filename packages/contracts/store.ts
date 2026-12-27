import { z } from 'zod';
import { MAX_CENTS } from '../money/index.ts';

const cents = z
  .string()
  .regex(/^\d{1,19}$/)
  .pipe(z.string().refine((s) => BigInt(s) <= MAX_CENTS));
const product = z.object({ sku: z.uuid(), title: z.string(), price: cents });
const offer = product.extend({ available: z.number().int().nonnegative() });
export const order = product.extend({ id: z.uuid(), state: z.enum(['reserved', 'claimed', 'refunded']) });
export const catalog = z.object({ balance: cents, offers: z.array(offer), orders: z.array(order) });
export type Offer = z.infer<typeof offer>;
export type Order = z.infer<typeof order>;
export const uuid = z.uuid().toLowerCase();
export const command = z.strictObject({
  sku: uuid,
  requestId: uuid,
  expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
});
export type BuyCommand = z.infer<typeof command>;
