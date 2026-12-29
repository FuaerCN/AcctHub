import { z } from 'zod';
import { api } from '../../../shop';
import { session } from './orders.api';

const amount = z.string().regex(/^\d+$/);
const breakdown = { procurement: amount, fees: amount, adjustments: amount };
const funds = z.object({
  available: amount,
  ...breakdown,
  shops: z.array(
    z.object({ branch: z.uuid(), slug: z.string(), available: amount, revision: z.int(), ...breakdown })
  ),
});
export const operatingFunds = (signal: AbortSignal) => api(funds, session(), '/branches/funds', { signal });

export const allocate = (branch: string, revision: number, cents: string) =>
  api(z.object({ ok: z.literal(true) }), session(), '/branches/funds', {
    method: 'POST',
    body: JSON.stringify({ branch, revision, cents }),
  });
