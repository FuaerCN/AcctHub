import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { coupon, uuid } from '../../packages/contracts/store.ts';
import type { Actor } from '../../packages/store/index.ts';
import {
  byRequest,
  campaign,
  coupons,
  couponsForAdmin,
  createCoupon,
  history,
  previewSale,
  setCampaign,
} from '../../packages/store/promotions.ts';
export function installPromotions(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/manage/coupons', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await couponsForAdmin(db, actor.tenant));
  });
  app.post('/api/manage/coupons', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({
        code: coupon,
        label: z.string().trim().min(1).max(100),
        value: z.string().regex(/^[1-9]\d{0,11}$/),
        minimum: z.string().regex(/^(0|[1-9]\d{0,11})$/),
        percent: z.boolean(),
        limit: z.int().min(0).max(1000000),
        expires: z.iso.datetime().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success || (input.data.percent && Number(input.data.value) > 9999))
      return c.json({ code: 'INVALID' }, 400);
    return c.json(await campaign(db, actor, input.data));
  });
  app.post('/api/manage/coupons/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    const input = z
      .strictObject({ active: z.boolean().nullable(), revision: z.int().nonnegative() })
      .safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return (await setCampaign(db, actor, id.data, input.data.revision, input.data.active))
      ? c.json({ ok: true })
      : c.json({ code: 'CONFLICT' }, 409);
  });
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
    const { price, retail, discount, kind, premium, collector } = await previewSale(
      db,
      c.get('actor'),
      input.data.sku,
      input.data.coupon
    );
    return c.json({ price, collector, pricing: { retail, discount, kind, premium } });
  });
}
