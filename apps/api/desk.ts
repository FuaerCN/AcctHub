import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { uuid } from '../../packages/contracts/store.ts';
import {
  act,
  annotate,
  customerProfile,
  customers,
  historyQuery,
  incidentHistory,
  incidentInput,
  incidentQuery,
  incidents,
  noteInput,
  orderFunds,
  overview,
  peopleQuery,
} from '../../packages/operations/desk.ts';
import { analysisQuery, deskAnalysis } from '../../packages/operations/desk-analysis.ts';
import type { Actor } from '../../packages/store/index.ts';

function manages(actor: Actor) {
  return actor.role === 'admin' || actor.duty === 'operations';
}
export function installDesk(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.use('/api/manage/desk/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = c.get('actor');
    if (!manages(actor) && (c.req.method !== 'GET' || (actor.duty !== 'finance' && actor.duty !== 'audit')))
      return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/manage/desk/summary', async (c) => c.json(await overview(db, c.get('actor').tenant)));
  app.get('/api/manage/desk/analysis', async (c) => {
    const input = analysisQuery.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await deskAnalysis(db, c.get('actor').tenant, input.data));
  });
  app.get('/api/manage/desk/issues', async (c) => {
    const input = incidentQuery.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await incidents(db, c.get('actor').tenant, input.data));
  });
  app.get('/api/manage/desk/history', async (c) => {
    const input = historyQuery.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await incidentHistory(db, c.get('actor').tenant, input.data));
  });
  app.post('/api/manage/desk/issues', async (c) => {
    const input = incidentInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await act(db, c.get('actor'), input.data));
  });
  app.get('/api/manage/desk/customers', async (c) => {
    if (!manages(c.get('actor'))) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = peopleQuery.safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await customers(db, c.get('actor').tenant, input.data));
  });
  app.get('/api/manage/desk/customers/:buyer', async (c) => {
    if (!manages(c.get('actor'))) return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('buyer'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const data = await customerProfile(db, c.get('actor').tenant, id.data);
    return data ? c.json(data) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/manage/desk/customers/:buyer', async (c) => {
    const id = uuid.safeParse(c.req.param('buyer'));
    const input = noteInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await annotate(db, c.get('actor'), id.data, input.data));
  });
  app.get('/api/manage/desk/orders/:id', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const data = await orderFunds(db, c.get('actor').tenant, id.data);
    return data ? c.json(data) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
