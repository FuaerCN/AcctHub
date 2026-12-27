import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { alerts, article, articles, preference, save, subscribe } from '../../packages/content/index.ts';
import { mappedSlug, slugSchema } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
export function installPublicContent(app: App, db: Db) {
  app.get('/api/shops/:slug/articles', async (c) => {
    c.header('Cache-Control', 'no-store');
    const slug = slugSchema.safeParse(c.req.param('slug'));
    const mapped = mappedSlug(c.req.url);
    if (!slug.success || (mapped && mapped !== slug.data)) return c.json({ code: 'NOT_FOUND' }, 404);
    return c.json(await articles(db, { slug: slug.data }));
  });
}
export function installContent(app: App, db: Db) {
  app.get('/api/manage/articles', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await articles(db, a));
  });
  app.post('/api/manage/articles', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = article.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await save(db, a, input.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/restock-alerts', async (c) => c.json(await alerts(db, c.get('actor'))));
  app.post('/api/restock-alerts', async (c) => {
    const input = preference.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await subscribe(db, c.get('actor'), input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
}
