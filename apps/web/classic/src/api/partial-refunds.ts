import { z } from 'zod';
import { api } from '../../../shop';
import { post } from './branch';
import { session } from './orders.api';

const cents = z.string().regex(/^\d+$/);
const routes = { wallet: cents, channel: cents };
const partialRefunds = z.object({
  total: cents,
  ...routes,
  refunded: cents,
  held: cents,
  available: cents,
  provider: z.enum(['stripe', 'epay', 'alipay', 'usdt']).nullable(),
  canRefund: z.boolean(),
  history: z.array(
    z.object({
      requestId: z.uuid(),
      cents,
      ...routes,
      state: z.enum(['pending', 'succeeded', 'failed']),
      reason: z.string(),
      created: z.string(),
    })
  ),
});
export type RefundSummary = z.infer<typeof partialRefunds>;
type Input = { requestId: string; cents: string; reason: string; expectedRefunded: string };
const route = (id: string) => `/orders/${z.uuid().parse(id)}/partial-refunds`;
export const partialApi = {
  read: (id: string, signal: AbortSignal, token?: string) =>
    api(partialRefunds, token ?? session(), route(id), { signal }),
  request: (id: string, input: Input) => api(partialRefunds, session(), route(id), post(input)),
  check: (requestId: string) =>
    api(partialRefunds, session(), `/partial-refunds/${z.uuid().parse(requestId)}/check`, post({})),
};
