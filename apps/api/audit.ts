import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { audit, filter } from '../../packages/audit/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installAudit(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/audit', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = filter.safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await audit(db, actor.tenant, parsed.data));
  });
}
