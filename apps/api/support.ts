import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { FinanceConflict } from '../../packages/finance/reversals.ts';
import type { Actor } from '../../packages/store/index.ts';
import { SupportError, submit, threads } from '../../packages/support/index.ts';

const command = z
  .strictObject({
    orderId: z.uuid().toLowerCase(),
    revision: z.int().min(0).max(2147483646),
    action: z.enum(['message', 'close', 'replace']),
    category: z.enum(['missing', 'invalid', 'description', 'exchange', 'refund', 'other']).optional(),
    decision: z.enum(['refund', 'credit']).optional(),
    creditCents: z
      .string()
      .regex(/^[1-9]\d{0,14}$/)
      .optional(),
    body: z.string().trim().max(1500).default(''),
  })
  .refine((x) => (x.decision === 'credit') === (x.creditCents !== undefined))
  .refine((input) => input.action !== 'message' || !!input.body);
export function installSupport(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/support', async (c) => {
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .safeParse(c.req.query('page') ?? 0);
    const orderId = z.uuid().optional().safeParse(c.req.query('orderId'));
    if (!page.success || !orderId.success || (orderId.data && page.data !== 0))
      return c.json({ code: 'INVALID' }, 400);
    return c.json(await threads(db, c.get('actor'), page.data, orderId.data));
  });
  app.post('/api/support', async (c) => {
    const data = command.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    try {
      await submit(db, c.get('actor'), data.data);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof FinanceConflict) return c.json({ code: 'CONFLICT' }, 409);
      if (!(e instanceof SupportError)) throw e;
      return c.json(
        { code: e.message },
        e.message === 'FORBIDDEN' ? 403 : e.message === 'NOT_FOUND' ? 404 : 409
      );
    }
  });
}
