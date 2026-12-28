import { z } from 'zod';
import { api } from '../../../shop';
import { session } from './orders.api';

const amount = z.string().regex(/^\d+$/);
const breakdown = { procurement: amount, fees: amount, adjustments: amount };
const funds = z.object({
  available: amount,
  ...breakdown,
  shops: z.array(z.object({ branch: z.uuid(), slug: z.string(), ...breakdown })),
});
export const operatingFunds = (signal: AbortSignal) => api(funds, session(), '/branches/funds', { signal });
