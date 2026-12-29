import { z } from 'zod';

export const duty = z.enum(['operations', 'support', 'warehouse', 'procurement', 'finance', 'audit']);
export type Duty = z.infer<typeof duty>;
export const staffChange = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('invite'),
    email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
    duty,
  }),
  z.strictObject({ action: z.literal('select'), id: z.uuid() }),
  z.strictObject({ action: z.literal('accept'), id: z.uuid() }),
  z.strictObject({ action: z.literal('revoke'), id: z.uuid() }),
]);
export const assignments = z.array(
  z.object({
    id: z.uuid(),
    email: z.string(),
    duty,
    active: z.boolean(),
    selected: z.boolean(),
    expires: z.coerce.date(),
  })
);
