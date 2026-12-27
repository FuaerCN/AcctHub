import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { catalog, command, uuid } from '../../packages/contracts/store.ts';
import { type Actor, buy, Conflict, finish } from '../../packages/store/index.ts';
import { session, snapshot } from '../../packages/store/read.ts';

export function createApp(db: PostgresJsDatabase) {
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const token = c.req.header('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!token) return c.json({ code: 'UNAUTHORIZED' }, 401);
    const actor = await session(db, token);
    if (!actor) return c.json({ code: 'UNAUTHORIZED' }, 401);
    c.set('actor', actor);
    await next();
  });
  app.onError((err, c) => {
    if (err instanceof Conflict) return c.json({ code: err.message }, 409);
    const cause = err.cause;
    if (
      cause instanceof Error &&
      'constraint_name' in cause &&
      cause.constraint_name === 'ledger_wallet_nonnegative'
    )
      return c.json({ code: 'INSUFFICIENT' }, 409);
    console.error('交易处理异常', err.name);
    return c.json({ code: 'INTERNAL' }, 500);
  });
  app.get('/api/store', async (c) => {
    const { tenant, buyer } = c.get('actor');
    const data = await snapshot(db, { tenant, buyer });
    return c.json(catalog.parse(data));
  });
  app.post('/api/orders', async (c) => {
    const input = command.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await buy(db, c.get('actor'), input.data));
  });
  app.post('/api/orders/:id/:action', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    const action = c.req.param('action');
    if (!id.success || !['refund', 'claim'].includes(action)) return c.json({ code: 'INVALID' }, 400);
    const result = await finish(db, c.get('actor'), id.data, action === 'claim' ? 'claimed' : 'refunded');
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  return app;
}
