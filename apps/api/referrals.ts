import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { configure, referrals } from '../../packages/referrals/index.ts';
import type { Actor } from '../../packages/store/index.ts';
export function installReferrals(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/referrals', async (c) => c.json(await referrals(db, c.get('actor'))));
  app.post('/api/referrals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({ bps: z.int().min(0).max(10000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    await configure(db, actor, input.data.bps);
    return c.json({ ok: true });
  });
}
