import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { allowance } from '../../packages/identity/index.ts';
import { approval, draft, request, review, view } from '../../packages/locales/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installLocales(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/manage/locales/:sku', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = z.uuid().safeParse(c.req.param('sku'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const result = await view(db, actor.tenant, id.data);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/manage/locales/draft', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = request.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `locale-ai:${actor.tenant}`, 10))) return c.json({ code: 'RATE_LIMITED' }, 429);
    const result = await draft(db, actor.tenant, parsed.data);
    return typeof result === 'string' ? c.json({ code: result }, 409) : c.json(result);
  });
  app.post('/api/manage/locales/review', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = approval.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return (await review(db, actor, parsed.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
}
