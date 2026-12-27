import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { audit, filter, recordAccess } from '../../packages/audit/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installAudit(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.use('/api/*', async (c, next) => {
    const actor = c.get('actor');
    await next();
    if ((actor?.role === 'admin' || actor?.duty) && c.req.method === 'GET' && c.res.ok) {
      const section = c.req.path.split('/')[2];
      if (/^[a-z-]{1,40}$/.test(section)) await recordAccess(db, actor, section);
    }
  });
  app.post('/api/audit/export', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = z
      .strictObject({ area: z.enum(['audit', 'finance']), count: z.int().min(0).max(1000000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    await recordAccess(db, actor, data.data.area, data.data.count);
    return c.json({ ok: true });
  });
  app.get('/api/audit', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = filter.safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await audit(db, actor.tenant, parsed.data));
  });
}
