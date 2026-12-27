import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import type { Actor } from '../../packages/store/index.ts';
import { command, config, configure, overview, TierError, upgrade } from '../../packages/tiers/index.ts';

export function installTiers(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/tiers', async (c) => c.json(await overview(db, c.get('actor'))));
  app.post('/api/tiers/config', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = config.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return respond(() => configure(db, actor, input.data));
  });
  app.post('/api/tiers/upgrade', async (c) => {
    const input = command.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return respond(() => upgrade(db, c.get('actor'), input.data));
  });
}
async function respond(apply: () => Promise<object>) {
  try {
    return Response.json(await apply());
  } catch (error) {
    if (error instanceof TierError)
      return Response.json(
        { code: error.message },
        { status: error.message === 'FORBIDDEN' ? 403 : error.message === 'INVALID' ? 400 : 409 }
      );
    if (
      error instanceof Error &&
      error.cause instanceof Error &&
      'constraint_name' in error.cause &&
      error.cause.constraint_name === 'ledger_wallet_nonnegative'
    )
      return Response.json({ code: 'INSUFFICIENT' }, { status: 409 });
    throw error;
  }
}
