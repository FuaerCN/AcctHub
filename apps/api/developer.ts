import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { base, createInput, openApi, operations, routes } from '../../packages/developer/contract.ts';
import { create, invoke, overview, revoke, rotate } from '../../packages/developer/index.ts';
import type { Actor } from '../../packages/store/index.ts';

type Env = { Variables: { actor: Actor } };
export function installOpenApi(app: Hono<Env>, db: Db) {
  const contract = openApi();
  app.get(`${base}/openapi.json`, (c) => c.json(contract));
  for (const name of operations) {
    const route = routes[name];
    const handler = async (c: Context<Env>) => {
      const key = c.req.header('Authorization')?.match(/^Bearer (app_[a-f0-9]{64})$/)?.[1];
      if (!key) return c.json({ code: 'UNAUTHORIZED' }, 401, { 'Cache-Control': 'no-store' });
      const body = route.input ? await c.req.json().catch(() => null) : undefined;
      const result = await invoke(db, key, name, c.req.param('sku') ?? c.req.param('requestId'), body);
      return Response.json(result.body, {
        status: result.status,
        headers: { 'Cache-Control': 'no-store', ...(result.status === 429 ? { 'Retry-After': '60' } : {}) },
      });
    };
    const path = `${base}${route.path}`;
    if (route.method === 'get') app.get(path, handler);
    else app.post(path, handler);
  }
}

export function installDeveloper(app: Hono<Env>, db: Db) {
  app.get('/api/developer', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await overview(db, a));
  });
  app.post('/api/developer', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = createInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await create(db, a, input.data));
  });
  app.post('/api/developer/:id/rotate', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await rotate(db, a, id.data));
  });
  app.delete('/api/developer/:id', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    await revoke(db, a, id.data);
    return c.json({ ok: true });
  });
}
