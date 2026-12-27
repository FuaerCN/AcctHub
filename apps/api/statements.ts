import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { compare, readStatement, recentChecks } from '../../packages/finance/statements.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installStatements(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  const path = '/api/finance/statements';
  app.get(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json({ tenant: actor.tenant, items: await recentChecks(db, actor.tenant) });
  });
  app.post(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = await readStatement(c.req.raw.body).catch(() => null);
    if (!input || input.tenant !== actor.tenant) return c.json({ code: 'INVALID' }, 400);
    try {
      const issues = await compare(db, input, actor.buyer);
      return c.json({ issues });
    } catch (e) {
      if (e instanceof RangeError) return c.json({ code: 'INVALID' }, 400);
      throw e;
    }
  });
}
