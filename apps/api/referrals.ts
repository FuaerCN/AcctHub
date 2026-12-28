import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { coupon, uuid } from '../../packages/contracts/store.ts';
import {
  configure,
  preview,
  referralHistory,
  referrals,
  setCreditRate,
} from '../../packages/referrals/index.ts';
import type { Actor } from '../../packages/store/index.ts';
export function installReferrals(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.post('/api/referrals/quote', async (c) => {
    const input = z
      .strictObject({ sku: uuid, coupon: coupon.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await preview(db, c.get('actor'), input.data.sku, input.data.coupon));
  });
  app.post('/api/referrals/credits', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({
        bps: z.int().min(0).max(10000),
        limits: z
          .strictObject({
            enabled: z.boolean(),
            minimum: z.string().regex(/^(0|[1-9]\d{0,11})$/),
            maximum: z.string().regex(/^(0|[1-9]\d{0,11})$/),
          })
          .optional(),
        version: z.int().min(0).max(2147483646),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    await setCreditRate(db, actor, input.data.bps, input.data.version, input.data.limits);
    return c.json({ ok: true });
  });
  app.get('/api/referrals', async (c) => c.json(await referrals(db, c.get('actor'))));
  app.get('/api/referrals/history', async (c) => {
    const offset = z.coerce.number().int().min(0).max(2000000).default(0);
    const page = z.strictObject({ rewards: offset, transactions: offset }).safeParse(c.req.query());
    if (!page.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await referralHistory(db, c.get('actor'), page.data.rewards, page.data.transactions));
  });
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
