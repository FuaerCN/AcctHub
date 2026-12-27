import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  approve,
  configureLimit,
  fulfillment,
  limitInput,
  reviews,
} from '../../packages/store/fulfillment.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installFulfillment(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  const path = '/api/manage/fulfillment';
  app.get(`${path}/reviews`, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .safeParse(c.req.query('page') ?? 0);
    if (!page.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await reviews(db, actor, page.data));
  });
  app.post(`${path}/approve`, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z.strictObject({ id: z.uuid() }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await approve(db, actor, input.data.id)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
  app.get(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await fulfillment(db, actor.tenant));
  });
  app.post(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = limitInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await configureLimit(db, actor, input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
}
