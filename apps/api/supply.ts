import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Actor } from '../../packages/store/index.ts';
import { batchOrders, manageSupply, supplyCommand, supplyReport } from '../../packages/store/supply.ts';

const page = z
  .string()
  .regex(/^\d{1,5}$/)
  .default('0')
  .transform(Number);
const query = z.strictObject({ page, batches: page });
function canRead(actor: Actor) {
  return (
    actor.role === 'admin' ||
    actor.duty === 'operations' ||
    actor.duty === 'warehouse' ||
    actor.duty === 'procurement'
  );
}
export function installSupply(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/manage/supply/orders', async (c) => {
    const actor = c.get('actor');
    if (!canRead(actor)) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z.strictObject({ sku: z.uuid(), batch: z.uuid(), page }).safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await batchOrders(db, actor.tenant, input.data.sku, input.data.batch, input.data.page));
  });
  app.get('/api/manage/supply', async (c) => {
    const actor = c.get('actor');
    if (!canRead(actor)) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = query.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await supplyReport(db, actor.tenant, input.data.page, input.data.batches));
  });
  app.post('/api/manage/supply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' && actor.duty !== 'operations' && actor.duty !== 'warehouse')
      return c.json({ code: 'FORBIDDEN' }, 403);
    const input = supplyCommand.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const required = input.data.mode === 'copy' || input.data.mode === 'edit' ? 'operations' : 'warehouse';
    if (actor.role !== 'admin' && actor.duty !== required) return c.json({ code: 'FORBIDDEN' }, 403);
    await manageSupply(db, actor, input.data);
    return c.json({ ok: true });
  });
}
