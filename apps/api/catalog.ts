import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { reveal } from '../../packages/store/cards.ts';
import {
  change,
  issue,
  list,
  redeem,
  revokeVoucher,
  voucherBatch,
  voucherHistory,
} from '../../packages/store/catalog.ts';
import { archive, cards, editProduct, removeCard, saveProduct } from '../../packages/store/editor.ts';
import type { Actor } from '../../packages/store/index.ts';
import { confirmPaid, exportStock, locate } from '../../packages/store/stock-access.ts';

const cents = z.string().regex(/^[1-9]\d{0,11}$/);
const codes = z.array(z.string().trim().min(1).max(2048)).min(1).max(500);
const item = z.strictObject({
  title: z.string().trim().min(1).max(160),
  price: cents,
  cost: z.union([cents, z.literal('0')]),
  available: z.int().min(0).max(1000000),
});
export function installCatalog(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.use('/api/manage/stock/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.post('/api/manage/stock/lookup', async (c) => {
    const q = z
      .strictObject({ code: z.string().trim().min(1).max(2048) })
      .safeParse(await c.req.json().catch(() => null));
    if (!q.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await locate(db, c.get('actor'), q.data.code));
  });
  app.post('/api/manage/stock/export', async (c) => {
    const q = z.strictObject({ sku: uuid }).safeParse(await c.req.json().catch(() => null));
    if (!q.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await exportStock(db, c.get('actor'), q.data.sku));
  });
  app.post('/api/manage/stock/confirm', async (c) => {
    const q = z
      .strictObject({
        id: uuid,
        code: z
          .string()
          .trim()
          .max(2048)
          .refine((v) => !v.includes('\0') && !/[\r\n]/.test(v)),
        note: z.string().trim().max(500),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!q.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await confirmPaid(db, c.get('actor'), q.data.id, q.data));
  });
  app.get('/api/manage/vouchers', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await voucherHistory(db, actor.tenant));
  });
  app.post('/api/manage/vouchers', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({
        cents,
        count: z.int().min(1).max(50),
        note: z.string().trim().max(160).default(''),
        prefix: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z0-9-]{0,12}$/)
          .default(''),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    c.header('Cache-Control', 'private, no-store');
    return c.json(await voucherBatch(db, actor, input.data));
  });
  app.delete('/api/manage/vouchers/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await revokeVoucher(db, actor, id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'CONFLICT' }, 409);
  });
  app.post('/api/manage/products', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const value = editProduct.safeParse(await c.req.json().catch(() => null));
    if (!value.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await saveProduct(db, a, value.data));
  });
  app.post('/api/manage/products/:sku/archive', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const body = z
      .strictObject({ version: z.int().positive() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success || !sku.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await archive(db, a, sku.data, body.data.version));
  });
  app.get('/api/manage/products/:sku/cards', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    if (!sku.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await cards(db, a, sku.data));
  });
  app.delete('/api/manage/products/:sku/cards/:id', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const id = z
      .string()
      .regex(/^[1-9]\d{0,17}$/)
      .safeParse(c.req.param('id'));
    if (!id.success || !sku.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await removeCard(db, a, sku.data, id.data));
  });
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
          .regex(/^[a-z0-9-]{0,12}[0-9a-f]{36}$/i),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await redeem(db, c.get('actor'), v.data.code));
  });
}
