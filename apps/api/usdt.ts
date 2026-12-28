import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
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
  recheck,
  review,
} from '../../packages/usdt/index.ts';
import { marketRate } from '../../packages/usdt/rate.ts';
import { custody, refund } from '../../packages/usdt/returns.ts';
export function installUsdt(
  app: Hono<{ Variables: { actor: Actor } }>,
  db: PostgresJsDatabase,
  config = networks()
) {
  app.get('/api/manage/usdt/rate', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    if (!(await allowance(db, `fx-read:${a.tenant}`, 12))) return c.json({ code: 'RATE_LIMITED' }, 429);
    if (!config.length || (!process.env.COINGECKO_DEMO_KEY && new Set(config.map((n) => n.cnyRate)).size > 1))
      return c.json({ code: 'UNAVAILABLE' }, 409);
    const rate = await marketRate(config[0].cnyRate);
    return rate ? c.json(rate) : c.json({ code: 'UNAVAILABLE' }, 409);
  });
  app.get('/api/usdt', async (c) => {
    const actor = c.get('actor');
    return c.json({
      custody: actor.role === 'admin' && !!custody(),
      networks:
        actor.role === 'admin'
          ? []
          : config.map((n) => ({
              network: n.network,
              cnyRate: n.cnyRate,
              automatic: !!n.rpc,
              live: !!process.env.COINGECKO_DEMO_KEY,
            })),
      items: await history(db, actor),
    });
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
        case 'recheck':
        case 'refund': {
          if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
          const input = z.strictObject({ id: z.uuid() }).safeParse(body);
          if (!input.success) return c.json({ code: 'INVALID' }, 400);
          if (c.req.param('action') === 'refund') await refund(db, a, input.data.id, config);
          else await recheck(db, a, input.data.id);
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
