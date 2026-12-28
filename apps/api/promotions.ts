import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { coupon, uuid } from '../../packages/contracts/store.ts';
import type { Actor } from '../../packages/store/index.ts';
import { byRequest, coupons, createCoupon, history, previewSale } from '../../packages/store/promotions.ts';
export function installPromotions(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/orders/request/:requestId', async (c) => {
    const id = uuid.safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json({ order: await byRequest(db, c.get('actor'), id.data) });
  });
  app.get('/api/orders', async (c) => {
    const input = z
      .object({
        q: z.string().trim().max(160).default(''),
        page: z.coerce.number().int().min(1).max(1000000).default(1),
      })
      .safeParse(c.req.query());
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await history(db, c.get('actor'), input.data.q, input.data.page));
  });
  app.get('/api/coupons', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json({ items: await coupons(db, actor.tenant) });
  });
  app.post('/api/coupons', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({
        code: coupon,
        cents: z.string().regex(/^[1-9]\d{0,11}$/),
        days: z.int().min(1).max(365),
        limit: z.int().min(1).max(100000),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    await createCoupon(db, actor, input.data);
    return c.json({ ok: true });
  });
  app.post('/api/quote', async (c) => {
    const input = z.strictObject({ sku: uuid, coupon }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const { price, retail, discount, kind, premium } = await previewSale(
      db,
      c.get('actor'),
      input.data.sku,
      input.data.coupon
    );
    return c.json({ price, pricing: { retail, discount, kind, premium } });
  });
}
