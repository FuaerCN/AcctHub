import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { layout } from '../../packages/contracts/navigation.ts';
import { uuid } from '../../packages/contracts/store.ts';
import { batch, batchCommand, cancelListing } from '../../packages/sites/batch.ts';
import { changes, edit, mappedSlug, settings, slugSchema, storefront } from '../../packages/sites/index.ts';
import { arrange } from '../../packages/sites/navigation.ts';
import { changeTrading, pauseCommand, trading } from '../../packages/sites/pause.ts';
import type { Actor } from '../../packages/store/index.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
export function installPublicSites(app: App, db: PostgresJsDatabase) {
  app.get('/api/site', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ slug: mappedSlug(c.req.url) });
  });
  app.get('/api/shops/:slug', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = slugSchema.safeParse(c.req.param('slug'));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const host = mappedSlug(c.req.url);
    if (host && host !== parsed.data) return c.json({ code: 'NOT_FOUND' }, 404);
    const data = await storefront(db, parsed.data);
    return data ? c.json(data) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
export function installSites(app: App, db: PostgresJsDatabase) {
  app.post('/api/manage/navigation', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = layout.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return (await arrange(db, actor, data.data.revision, data.data.sections))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
  app.delete('/api/manage/site/batch/:id', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await cancelListing(db, a.tenant, id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
  app.post('/api/manage/site/batch', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = batchCommand.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const result = await batch(db, actor, input.data);
    if (!result) return c.json({ code: 'STALE' }, 409);
    if (input.data.apply && result.blocked) return c.json({ code: 'CONFLICT' }, 409);
    return c.json(result);
  });
  app.get('/api/manage/trading', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await trading(db, a.tenant));
  });
  app.post('/api/manage/trading', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = pauseCommand.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await changeTrading(db, a, input.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/manage/site', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await settings(db, actor.tenant));
  });
  app.patch('/api/manage/site', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = changes.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await edit(db, actor, input.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
}
