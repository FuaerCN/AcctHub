import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { deliveries, retry } from '../../packages/hooks/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installHooks(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/manage/hooks', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .safeParse(c.req.query('page') ?? 0);
    if (!page.success) return c.json({ code: 'INVALID' }, 400);
    const rows = await deliveries(db, a.tenant, page.data);
    return c.json({ items: rows.slice(0, 20), more: rows.length > 20 });
  });
  app.post('/api/manage/hooks/retry', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({ id: z.uuid(), generation: z.int().positive().max(2147483647) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await retry(db, a, input.data.id, input.data.generation))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
}
