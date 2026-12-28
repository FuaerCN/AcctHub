import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { FinanceConflict } from '../../packages/finance/reversals.ts';
import type { Actor } from '../../packages/store/index.ts';
import { SupportError, submit, threads } from '../../packages/support/index.ts';
import { openTicket, respond, tickets } from '../../packages/support/tickets.ts';

const ticketId = z.coerce.number().int().min(1).max(2147483647);
const start = z
  .strictObject({
    orderId: z.uuid().toLowerCase().optional(),
    topic: z.enum(['after_sale', 'order_issue', 'account_issue', 'recharge', 'other']),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(1500),
  })
  .refine((v) => v.topic !== 'after_sale' || !!v.orderId);
const response = z
  .strictObject({
    revision: z.int().min(1).max(2147483646),
    action: z.enum(['message', 'close']),
    body: z.string().trim().max(1500).default(''),
  })
  .refine((v) => v.action === 'close' || !!v.body);

function failure(error: unknown) {
  if (!(error instanceof SupportError)) throw error;
  return Response.json(
    { code: error.message },
    { status: error.message === 'FORBIDDEN' ? 403 : error.message === 'NOT_FOUND' ? 404 : 409 }
  );
}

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
  app.get('/api/support/tickets', async (c) => {
    const filter = z
      .strictObject({
        page: z.coerce.number().int().min(0).max(100000).default(0),
        view: z.enum(['own', 'inbox']).default('own'),
      })
      .safeParse(c.req.query());
    if (!filter.success) return c.json({ code: 'INVALID' }, 400);
    try {
      const rows = await tickets(db, c.get('actor'), filter.data.page, filter.data.view === 'inbox');
      return c.json({ items: rows, total: rows[0]?.total ?? 0 });
    } catch (error) {
      return failure(error);
    }
  });
  app.post('/api/support/tickets', async (c) => {
    const input = start.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json({ id: await openTicket(db, c.get('actor'), input.data) });
    } catch (error) {
      return failure(error);
    }
  });
  app.get('/api/support/tickets/:id', async (c) => {
    const id = ticketId.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const [ticket] = await tickets(db, c.get('actor'), 0, false, id.data);
    return ticket ? c.json(ticket) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/support/tickets/:id', async (c) => {
    const id = ticketId.safeParse(c.req.param('id'));
    const input = response.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    try {
      await respond(db, c.get('actor'), id.data, input.data);
      return c.json({ ok: true });
    } catch (error) {
      return failure(error);
    }
  });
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
