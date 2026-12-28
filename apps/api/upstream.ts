import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Actor } from '../../packages/store/index.ts';
import { availability } from '../../packages/upstream/availability.ts';
import { BudgetExceeded, budgetInput, setBudget } from '../../packages/upstream/budget.ts';
import {
  configured,
  consoleState,
  itemAction,
  preference,
  saveRule,
  settings,
  synchronize,
  updateItem,
} from '../../packages/upstream/console.ts';
import {
  overview,
  products,
  purchase,
  recover,
  routeState,
  ruleInput,
  sourceOne,
  sources,
} from '../../packages/upstream/index.ts';
import { funds, identifier, permitted } from '../../packages/upstream/protocol.ts';

const request = z.strictObject({
  bindingVersion: z.int().min(0).optional(),
  requestId: z.uuid().toLowerCase(),
  source: z.string().regex(/^[a-z0-9_-]{1,48}$/),
  remoteSku: identifier,
  sku: z.uuid().toLowerCase(),
  cents: z.string().regex(/^[1-9]\d{0,11}$/),
});
export function installUpstream(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.use('/api/upstream/*', async (c, next) => {
    if (c.get('actor').role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/upstream/console', async (c) => c.json(await consoleState(db, c.get('actor'))));
  app.post('/api/upstream/settings', async (c) => {
    const input = preference.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await settings(db, c.get('actor'), input.data));
  });
  app.post('/api/upstream/bindings', async (c) => {
    const input = ruleInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await saveRule(db, c.get('actor'), input.data));
  });
  app.post('/api/upstream/items', async (c) => {
    const input = itemAction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await updateItem(db, c.get('actor'), input.data));
  });
  app.get('/api/upstream/balance/:source', async (c) => {
    const amount = await funds(configured(c.get('actor').tenant, c.req.param('source')));
    return amount === null ? c.json({ code: 'UPSTREAM' }, 502) : c.json({ cents: amount });
  });
  app.post('/api/upstream/sync/:source', async (c) =>
    c.json(await synchronize(db, c.get('actor'), c.req.param('source')))
  );
  app.post('/api/upstream/budget', async (c) => {
    const input = budgetInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await setBudget(db, c.get('actor'), input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/upstream', async (c) => {
    const { tenant } = c.get('actor');
    return c.json({
      routes: (await routeState(db, tenant)).active,
      sources: sources(tenant).map((s) => s.id),
      ...(await overview(db, tenant)),
    });
  });
  app.get('/api/upstream/products/:source', async (c) => {
    const source = sources(c.get('actor').tenant).find((s) => s.id === c.req.param('source'));
    if (!source) return c.json({ code: 'NOT_FOUND' }, 404);
    const data = await products(source);
    return data
      ? c.json(data.map((p) => (permitted(source, p.sku, p.price) ? p : { ...p, readOnly: true })))
      : c.json({ code: 'UPSTREAM' }, 502);
  });
  app.get('/api/upstream/availability', async (c) => c.json(await availability(db, c.get('actor').tenant)));
  app.post('/api/upstream/route', async (c) => {
    const cmd = request
      .pick({ requestId: true, sku: true, cents: true })
      .safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await sourceOne(db, c.get('actor'), cmd.data));
    } catch (error) {
      if (error instanceof BudgetExceeded) return c.json({ code: 'RATE_LIMITED' }, 429);
      throw error;
    }
  });
  app.post('/api/upstream', async (c) => {
    const parsed = request.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await purchase(db, c.get('actor'), parsed.data));
    } catch (error) {
      if (error instanceof BudgetExceeded) return c.json({ code: 'RATE_LIMITED' }, 429);
      throw error;
    }
  });
  app.post('/api/upstream/:requestId/recover', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await recover(db, c.get('actor').tenant, id.data));
  });
}
