import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { reveal } from '../../packages/store/cards.ts';
import { change, issue, list, redeem } from '../../packages/store/catalog.ts';
import type { Actor } from '../../packages/store/index.ts';

const cents = z.string().regex(/^[1-9]\d{0,11}$/);
const codes = z.array(z.string().trim().min(1).max(2048)).min(1).max(500);
const item = z.strictObject({
  title: z.string().trim().min(1).max(160),
  price: cents,
  cost: z.union([cents, z.literal('0')]),
  available: z.int().min(0).max(1000000),
});
export function installCatalog(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/manage', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json({ offers: await list(db, actor.tenant) });
  });
  app.post('/api/offers', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const v = item
      .extend({ published: z.boolean().optional(), codes: codes.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!v.success || (v.data.codes && v.data.available !== v.data.codes.length))
      return c.json({ code: 'INVALID' }, 400);
    return c.json(await change(db, actor, { mode: 'create', item: v.data, codes: v.data.codes }));
  });
  app.patch('/api/offers/:sku', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const v = item.extend({ version: z.int().positive() }).safeParse(await c.req.json().catch(() => null));
    if (!sku.success || !v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(
      await change(db, actor, { mode: 'update', sku: sku.data, item: v.data, version: v.data.version })
    );
  });
  app.post('/api/offers/:sku/cards', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const v = z.strictObject({ codes }).safeParse(await c.req.json().catch(() => null));
    if (!sku.success || !v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await change(db, actor, { mode: 'restock', sku: sku.data, codes: v.data.codes }));
  });
  app.get('/api/orders/:id/card', async (c) => {
    const { tenant, buyer } = c.get('actor');
    const id = uuid.safeParse(c.req.param('id'));
    const code = id.success && (await reveal(db, tenant, buyer, id.data));
    return code ? c.json({ code }) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/vouchers', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const v = z.strictObject({ cents }).safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await issue(db, actor, v.data.cents));
  });
  app.post('/api/redeem', async (c) => {
    const v = z
      .strictObject({
        code: z
          .string()
          .trim()
          .regex(/^[0-9a-f]{36}$/i),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await redeem(db, c.get('actor'), v.data.code));
  });
}
