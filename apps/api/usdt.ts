import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { allowance } from '../../packages/identity/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import {
  decision,
  history,
  Invalid,
  networks,
  proof,
  proofInput,
  quote,
  quoteInput,
  review,
} from '../../packages/usdt/index.ts';
export function installUsdt(
  app: Hono<{ Variables: { actor: Actor } }>,
  db: PostgresJsDatabase,
  config = networks()
) {
  app.get('/api/usdt', async (c) => {
    const actor = c.get('actor');
    return c.json({ networks: actor.role === 'admin' ? [] : config, items: await history(db, actor) });
  });
  app.post('/api/usdt/:action', async (c) => {
    const a = c.get('actor');
    const body = await c.req.json().catch(() => null);
    try {
      switch (c.req.param('action')) {
        case 'quote': {
          if (a.role === 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
          const input = quoteInput.safeParse(body);
          if (!input.success) return c.json({ code: 'INVALID' }, 400);
          if (!config.length) return c.notFound();
          if (!(await allowance(db, `usdt:${a.tenant}:${a.buyer}`, 8)))
            return c.json({ code: 'RATE_LIMITED' }, 429);
          await quote(db, a, input.data, config);
          break;
        }
        case 'proof': {
          const input = proofInput.safeParse(body);
          if (!input.success) return c.json({ code: 'INVALID' }, 400);
          await proof(db, a, input.data);
          break;
        }
        case 'review': {
          if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
          const input = decision.safeParse(body);
          if (!input.success) return c.json({ code: 'INVALID' }, 400);
          await review(db, a, input.data);
          break;
        }
        default:
          return c.notFound();
      }
      return c.json({ ok: true });
    } catch (e) {
      if (
        e instanceof Invalid ||
        (e instanceof Error && e.cause instanceof Error && 'code' in e.cause && e.cause.code === '23505')
      )
        return c.json({ code: 'CONFLICT' }, 409);
      throw e;
    }
  });
}
