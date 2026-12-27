import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { buyBundle, createBundle, listBundles, receipt } from '../../packages/bundles/index.ts';
import { formAnswers } from '../../packages/contracts/forms.ts';
import { uuid } from '../../packages/contracts/store.ts';
import type { Actor } from '../../packages/store/index.ts';

const price = z.string().regex(/^[1-9]\d{0,11}$/);
const create = z.strictObject({
  title: z.string().trim().min(1).max(160),
  price,
  skus: z
    .array(uuid)
    .min(2)
    .max(8)
    .refine((items) => new Set(items).size === items.length),
});
const checkout = z.strictObject({
  forms: z
    .record(z.uuid(), formAnswers)
    .refine((rows) => Object.keys(rows).length <= 8)
    .optional(),
  requestId: uuid,
  expectedCents: price,
});

export function installBundles(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/bundles', async (c) => c.json({ items: await listBundles(db, c.get('actor').tenant) }));
  app.post('/api/bundles', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = create.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await createBundle(db, actor, input.data));
  });
  app.post('/api/bundles/:sku/buy', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const input = checkout.safeParse(await c.req.json().catch(() => null));
    if (!sku.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(
      await buyBundle(db, actor, sku.data, input.data.requestId, input.data.expectedCents, input.data.forms)
    );
  });
  app.get('/api/bundles/receipts/:request', async (c) => {
    const request = uuid.safeParse(c.req.param('request'));
    if (!request.success) return c.json({ code: 'INVALID' }, 400);
    const result = await receipt(db, c.get('actor'), request.data);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
