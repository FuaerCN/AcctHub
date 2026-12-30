import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { checkPeriod, closing, history } from '../../packages/finance/closing.ts';
import { compare, previewStatement, readStatement, recentChecks } from '../../packages/finance/statements.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installStatements(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  const path = '/api/finance/statements';
  app.post(`${path}/period`, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const body = closing.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ code: 'INVALID' }, 400);
    const result = await checkPeriod(db, actor, body.data);
    return result ? c.json(result) : c.json({ code: 'CONFLICT' }, 409);
  });
  app.get(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json({
      tenant: actor.tenant,
      ...(await history(db, actor.tenant)),
      items: await recentChecks(db, actor.tenant),
    });
  });
  app.post(path, async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const previews = c.req.queries('preview') ?? [];
    if (previews.length > 1 || (previews.length === 1 && previews[0] !== '1'))
      return c.json({ code: 'INVALID' }, 400);
    const input = await readStatement(c.req.raw.body).catch(() => null);
    if (!input || input.tenant !== actor.tenant) return c.json({ code: 'INVALID' }, 400);
    try {
      if (previews.length === 1) return c.json(await previewStatement(db, input));
      const issues = await compare(db, input, actor.buyer);
      return c.json({ issues });
    } catch (e) {
      if (e instanceof RangeError) return c.json({ code: 'INVALID' }, 400);
      throw e;
    }
  });
}
