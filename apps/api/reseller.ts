import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { formAnswers } from '../../packages/contracts/forms.ts';
import { batchInput, batchPlace, batchRead, wallet } from '../../packages/reseller/batch.ts';
import {
  accessList,
  currentKey,
  issueKey,
  place,
  products,
  read,
  revokeKey,
  rotateAgentKey,
  withAgent,
} from '../../packages/reseller/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { clientAddress } from './network.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
const body = z.strictObject({
  form: formAnswers.optional(),
  sku: z.uuid().toLowerCase(),
  requestId: z.uuid().toLowerCase(),
  expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
});
const base = '/api/reseller/v1';
export function installReseller(app: App, db: PostgresJsDatabase) {
  const authorize = <T>(request: Request, run: Parameters<typeof withAgent<T>>[2]) =>
    withAgent(db, request.headers.get('Authorization')?.slice(7) ?? '', run, clientAddress(request));
  app.use(`${base}/*`, async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!c.req.header('Authorization')?.match(/^Bearer ah_[0-9a-f]{64}$/))
      return c.json({ code: 'UNAUTHORIZED' }, 401);
    await next();
  });
  app.get(`${base}/products`, async (c) => {
    const result = await authorize(c.req.raw, products);
    return result ? c.json({ products: result }) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/balance`, async (c) => {
    const result = await authorize(c.req.raw, wallet);
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.post(`${base}/batches`, async (c) => {
    const input = batchInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const result = await authorize(c.req.raw, (tx, actor) => batchPlace(tx, actor, input.data));
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/batches/:requestId`, async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const result = await authorize(c.req.raw, (tx, actor) => batchRead(tx, actor, id.data));
    if (result === null) return c.json({ code: 'UNAUTHORIZED' }, 401);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post(`${base}/orders`, async (c) => {
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const result = await authorize(c.req.raw, (tx, actor) => place(tx, actor, parsed.data));
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get(`${base}/orders/:requestId`, async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const result = await authorize(c.req.raw, (tx, actor) => read(tx, actor, id.data));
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
  app.get('/api/agent/key/access', async (c) => c.json(await accessList(db, c.get('actor'))));
  app.put('/api/agent/key/access', async (c) => {
    const input = z
      .strictObject({ addresses: z.array(z.union([z.ipv4(), z.ipv6()])).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await accessList(db, c.get('actor'), input.data.addresses));
  });
  app.get(path, async (c) => c.json({ active: await currentKey(db, c.get('actor')) }));
  app.post('/api/agent/key/rotate', async (c) => {
    const input = z.strictObject({ id: z.uuid() }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await rotateAgentKey(db, c.get('actor'), input.data.id));
  });
  app.post(path, async (c) => c.json(await issueKey(db, c.get('actor'))));
  app.delete(`${path}/:id`, async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await revokeKey(db, c.get('actor'), id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
