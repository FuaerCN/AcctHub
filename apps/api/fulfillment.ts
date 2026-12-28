import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { changeTrading, trading } from '../../packages/sites/pause.ts';
import { addBlock, block, blocked, checkSource, unblock } from '../../packages/store/controls.ts';
import {
  approve,
  configureLimit,
  deliveryStatus,
  fulfillment,
  holdDelivery,
  limitInput,
  reviews,
  riskEvents,
} from '../../packages/store/fulfillment.ts';
import { type Actor, Conflict } from '../../packages/store/index.ts';
import { budget, budgetInput, setBudget } from '../../packages/upstream/budget.ts';
import { clientAddress } from './network.ts';

export function installFulfillment(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  const path = '/api/manage/fulfillment';
  app.use('/api/*', async (c, next) => {
    if (
      c.req.method === 'POST' &&
      /^\/api\/(orders|checkout|pricing\/checkout|groups(?:\/[^/]+\/join)?|bundles\/[^/]+\/buy|flash)$/.test(
        c.req.path
      ) &&
      c.get('actor')?.role !== 'admin'
    ) {
      try {
        await checkSource(db, c.get('actor').tenant, clientAddress(c.req.raw));
      } catch (e) {
        if (e instanceof Conflict) return c.json({ code: 'FORBIDDEN' }, 403);
        throw e;
      }
    }
    await next();
  });
  app.post('/api/manage/controls/blocks', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = block.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await addBlock(db, actor, data.data));
  });
  app.delete('/api/manage/controls/blocks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = z.coerce.number().int().positive().max(2147483647).safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await unblock(db, actor.tenant, id.data));
  });
  app.post('/api/manage/controls/rules', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = z
      .strictObject({ rule: limitInput, budget: budgetInput })
      .safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    await db.transaction(async (tx) => {
      if (
        !(await setBudget(tx, actor, data.data.budget)) ||
        !(await configureLimit(tx, actor, data.data.rule))
      )
        throw new Conflict('STALE');
    });
    return c.json({ ok: true });
  });
  app.get('/api/manage/controls', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(
      await db.transaction(
        async (tx) => ({
          sales: await trading(tx, a.tenant),
          blocks: await blocked(tx, a.tenant),
          events: await riskEvents(tx, a.tenant),
          delivery: await deliveryStatus(tx, a.tenant),
          rule: await fulfillment(tx, a.tenant),
          budget: await budget(tx, a.tenant),
        }),
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      )
    );
  });
  app.post('/api/manage/controls', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = z
      .strictObject({
        version: z.int().nonnegative(),
        delivery: z.int().nonnegative(),
        mode: z.enum(['normal', 'hold_delivery', 'maintenance']),
        reason: z.string().trim().min(1).max(240),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const { version, delivery, mode, reason } = parsed.data;
    await db.transaction(async (tx) => {
      const sales = await trading(tx, actor.tenant);
      if (sales.version !== version) throw new Conflict('STALE');
      const paused = mode === 'maintenance';
      if (paused !== sales.paused && !(await changeTrading(tx, actor, { paused, reason, version })))
        throw new Conflict('STALE');
      await holdDelivery(tx, actor, delivery, mode === 'hold_delivery', reason);
    });
    return c.json({ ok: true });
  });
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
    const input = z
      .strictObject({ id: z.uuid(), note: z.string().trim().max(240).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await approve(db, actor, input.data.id, input.data.note))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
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
