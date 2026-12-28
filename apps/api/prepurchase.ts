import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import type { Actor } from '../../packages/store/index.ts';
import {
  changePrepurchase,
  policyInput,
  prepurchase,
  prepurchaseInput,
  prepurchaseOptions,
} from '../../packages/store/prepurchase.ts';

export function installPrepurchase(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/branches/prepurchases', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent' && (actor.role !== 'admin' || actor.duty))
      return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await prepurchaseOptions(db, actor));
  });
  app.post('/api/branches/prepurchases/policy', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = policyInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await changePrepurchase(db, actor, input.data));
  });
  app.post('/api/branches/prepurchases', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = prepurchaseInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await prepurchase(db, actor, input.data));
  });
}
