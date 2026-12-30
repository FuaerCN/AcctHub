import { z } from 'zod';

export const externalProviders = ['stripe', 'alipay', 'epay', 'usdt'] as const;
export const collectorProviders = ['alipay', 'epay'] as const;
const restrictions = z.enum(['minimum', 'single', 'merchant', 'full', 'limit', 'walletOnly']);
export type Restriction = z.infer<typeof restrictions>;

// 预检和实际发起支付共用限制。收款范围、应付金额以服务端锁定的结算为准。
export function paymentRestriction(
  provider: string,
  cents: bigint,
  input: {
    cart?: boolean;
    collector?: readonly string[];
    due?: bigint;
    walletOnly?: boolean;
  }
): Restriction | null {
  if (input.walletOnly) return 'walletOnly';
  if (input.collector && !input.collector.includes(provider)) return 'merchant';
  if (input.cart && (provider === 'usdt' || provider === 'epay')) return 'single';
  if ((input.cart || input.collector) && input.due !== undefined && input.due !== cents) return 'full';
  if (cents < 1n || cents > 99999999n) return 'limit';
  if (provider === 'stripe' && cents < 500n) return 'minimum';
  return null;
}

export const cartSelection = z
  .array(z.uuid().toLowerCase())
  .min(1)
  .max(50)
  .refine((skus) => new Set(skus).size === skus.length);
export const cartPlan = z.array(
  z.object({
    items: z
      .array(z.object({ sku: z.uuid(), price: z.string().regex(/^[1-9]\d{0,7}$/), instant: z.boolean() }))
      .min(1)
      .max(10),
    collector: z.uuid().nullable(),
    reason: z
      .enum(['form', 'supply', 'standby', 'review', 'manual', 'separate', 'limits', 'channel'])
      .nullable(),
    channels: z.array(z.object({ provider: z.enum(externalProviders), reason: restrictions.nullable() })),
  })
);
export type CartGroup = z.infer<typeof cartPlan>[number];
