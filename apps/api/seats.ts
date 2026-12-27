import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { configure, list, preference, setLanguage, setting, settings } from '../../packages/seats/index.ts';
import type { Actor } from '../../packages/store/index.ts';
export function installSeats(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/manage/seats', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await settings(db, a.tenant));
  });
  app.post('/api/manage/seats', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = setting.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return (await configure(db, a, data.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/seats', async (c) => {
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .safeParse(c.req.query('page') ?? 0);
    if (!page.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await list(db, c.get('actor'), page.data));
  });
  app.post('/api/seats/language', async (c) => {
    const data = preference.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    await setLanguage(db, c.get('actor'), data.data);
    return c.json({ ok: true });
  });
}
