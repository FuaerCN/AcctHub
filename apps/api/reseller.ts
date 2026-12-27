import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { formAnswers } from '../../packages/contracts/forms.ts';
import { batchInput, batchPlace, batchRead, wallet } from '../../packages/reseller/batch.ts';
import {
  currentKey,
  issueKey,
  place,
  products,
  read,
  revokeKey,
  withAgent,
} from '../../packages/reseller/index.ts';
import type { Actor } from '../../packages/store/index.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
const body = z.strictObject({
  form: formAnswers.optional(),
  sku: z.uuid().toLowerCase(),
  requestId: z.uuid().toLowerCase(),
  expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
});
const base = '/api/reseller/v1';
export function installReseller(app: App, db: PostgresJsDatabase) {
  app.use(`${base}/*`, async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!c.req.header('Authorization')?.match(/^Bearer ah_[0-9a-f]{64}$/))
      return c.json({ code: 'UNAUTHORIZED' }, 401);
    await next();
  });
  app.get(`${base}/products`, async (c) => {
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', products);
    return result ? c.json({ products: result }) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/balance`, async (c) => {
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', wallet);
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.post(`${base}/batches`, async (c) => {
    const input = batchInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', (tx, actor) =>
      batchPlace(tx, actor, input.data)
    );
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/batches/:requestId`, async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', (tx, actor) =>
      batchRead(tx, actor, id.data)
    );
    if (result === null) return c.json({ code: 'UNAUTHORIZED' }, 401);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post(`${base}/orders`, async (c) => {
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', (tx, actor) =>
      place(tx, actor, parsed.data)
    );
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/orders/:requestId`, async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const result = await withAgent(db, c.req.header('Authorization')?.slice(7) ?? '', (tx, actor) =>
      read(tx, actor, id.data)
    );
    if (result === null) return c.json({ code: 'UNAUTHORIZED' }, 401);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
export function installKeys(app: App, db: PostgresJsDatabase) {
  const path = '/api/agent/key';
  app.use('/api/agent/key/*', async (c, next) => {
    if (c.get('actor').role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get(path, async (c) => c.json({ active: await currentKey(db, c.get('actor')) }));
  app.post(path, async (c) => c.json(await issueKey(db, c.get('actor'))));
  app.delete(`${path}/:id`, async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await revokeKey(db, c.get('actor'), id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
