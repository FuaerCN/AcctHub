import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  detail,
  distribution,
  filters,
  refund,
  refundInput,
  saleFilters,
  sales,
  search,
} from '../../packages/operations/index.ts';
import type { Actor } from '../../packages/store/index.ts';
export function installOperations(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.use('/api/manage/orders/*', async (c, next) => {
    if (c.get('actor').role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/manage/distribution', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await distribution(db, actor.tenant));
  });
  app.get('/api/manage/sales', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = saleFilters.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await sales(db, actor.tenant, input.data));
  });
  app.get('/api/manage/orders', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = filters.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await search(db, actor.tenant, input.data));
  });
  app.get('/api/manage/orders/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const row = await detail(db, c.get('actor').tenant, id.data);
    return row ? c.json(row) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/manage/orders/:id/refund', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const input = refundInput.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    const result = await refund(db, c.get('actor'), id.data, input.data.reason);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
