import { z } from 'zod';
import { post } from './fields';
import { api } from './shop';
export type PaymentTarget = { id: string; cents: string };
export function paymentRequest(
  session: string,
  target: PaymentTarget,
  provider: 'alipay' | 'epay' | 'stripe' | 'usdt',
  method?: string
) {
  return api(
    z.object({ requestId: z.uuid(), cents: z.string() }),
    session,
    `/checkout/${target.id}/payments`,
    post({ provider, method, cents: target.cents })
  );
}
