import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { gateways } from '../../packages/payments/index.ts';
import { channelGateways } from '../../packages/returns/channels.ts';
import { ReturnConflict } from '../../packages/returns/index.ts';
import { checkPartial, partialHistory, startPartial } from '../../packages/returns/partial.ts';
import type { Actor } from '../../packages/store/index.ts';

const command = z.strictObject({
  requestId: uuid,
  cents: z.string().regex(/^[1-9]\d{0,17}$/),
  expectedRefunded: z.string().regex(/^(0|[1-9]\d{0,17})$/),
  reason: z.string().trim().min(3).max(200),
});

export function installPartialRefunds(
  app: Hono<{ Variables: { actor: Actor } }>,
  db: Db,
  providers = gateways(),
  channels = channelGateways()
) {
  const sources = { providers, channels };
  const route = '/api/orders/:id/partial-refunds';
  app.get(route, async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await partialHistory(db, c.get('actor'), id.data, sources));
    } catch (error) {
      if (error instanceof ReturnConflict) return c.notFound();
      throw error;
    }
  });
  app.post(route, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id')),
      body = command.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await startPartial(db, actor, id.data, body.data, sources));
    } catch (error) {
      if (error instanceof ReturnConflict) return c.json({ code: 'CONFLICT' }, 409);
      throw error;
    }
  });
  app.post('/api/partial-refunds/:id/check', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await checkPartial(db, actor, id.data, sources));
    } catch (error) {
      if (error instanceof ReturnConflict) return c.notFound();
      throw error;
    }
  });
}
