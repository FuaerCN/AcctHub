import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { deliveries, retry } from '../../packages/hooks/index.ts';
import { allowance } from '../../packages/identity/index.ts';
import { InvalidIntegration, RemoteFailure } from '../../packages/mail/connectors.ts';
import { configure, remove, resend, riskTest, settings, test } from '../../packages/mail/integrations.ts';
import { changeProvider, configuration } from '../../packages/oidc/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installHooks(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.use('/api/manage/connectors/*', async (c, next) => {
    const a = c.get('actor');
    c.header('Cache-Control', 'no-store');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    if (c.req.method !== 'GET' && !(await allowance(db, `connectors:${a.tenant}:${a.buyer}`, 20)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    await next();
  });
  app.get('/api/manage/connectors/oidc', async (c) =>
    c.json(await configuration(db, c.get('actor').tenant, c.req.url))
  );
  app.post('/api/manage/connectors/oidc', async (c) => {
    const v = z
      .strictObject({ version: z.int().min(0).max(2147483646), enabled: z.boolean() })
      .safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    const response = await changeProvider(db, c.get('actor'), c.req.url, v.data.version, v.data.enabled);
    return response ? c.json(response) : c.json({ code: 'STALE' }, 409);
  });
  const connectors = z.enum(['mail', 'ai', 'notify', 'hook']);
  app.get('/api/manage/connectors/:kind', async (c) => {
    const kind = connectors.safeParse(c.req.param('kind'));
    if (!kind.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await settings(db, c.get('actor'), kind.data));
  });
  app.post('/api/manage/connectors/:kind/:action', async (c) => {
    const kind = connectors.safeParse(c.req.param('kind')),
      action = c.req.param('action'),
      actor = c.get('actor');
    const input: unknown = await c.req.json().catch(() => undefined);
    if (!kind.success || input === undefined) return c.json({ code: 'INVALID' }, 400);
    try {
      if (action === 'risk' && kind.data === 'notify') return c.json(await riskTest(db, actor));
      if (action === 'save') {
        const config = await configure(db, actor, kind.data, input);
        return c.json(kind.data === 'hook' ? { ok: true, webhook: config } : { ok: true, config });
      }
      if (action === 'remove' && kind.data === 'hook') {
        const { id } = z.strictObject({ id: z.int().positive() }).parse(input);
        return (await remove(db, actor, id)) ? c.json({ ok: true }) : c.json({ code: 'NOT_FOUND' }, 404);
      }
      if (action === 'resend' && kind.data === 'mail') {
        const { order } = z.strictObject({ order: z.uuid() }).parse(input);
        return c.json(await resend(db, actor, order));
      }
      if (action === 'test' || (action === 'optimize' && kind.data === 'ai'))
        return c.json(
          await test(db, actor, kind.data, action === 'test' && kind.data === 'ai' ? undefined : input)
        );
      return c.json({ code: 'INVALID' }, 400);
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof InvalidIntegration)
        return c.json({ code: 'INVALID' }, 400);
      if (error instanceof RemoteFailure) return c.json({ code: 'UPSTREAM' }, 502);
      throw error;
    }
  });
  app.get('/api/manage/hooks', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .safeParse(c.req.query('page') ?? 0);
    if (!page.success) return c.json({ code: 'INVALID' }, 400);
    const rows = await deliveries(db, a.tenant, page.data);
    return c.json({ items: rows.slice(0, 20), more: rows.length > 20 });
  });
  app.post('/api/manage/hooks/retry', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({ id: z.uuid(), generation: z.int().positive().max(2147483647) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await retry(db, a, input.data.id, input.data.generation))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
}
