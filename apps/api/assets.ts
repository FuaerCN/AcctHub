import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { deliver } from '../../packages/assets/files.ts';
import {
  configure,
  favorite,
  favorites,
  license,
  operation,
  query,
  renew,
  renewal,
  renewalBatch,
  renewBatch,
  rule,
  setFavorite,
  settings,
  shelf,
} from '../../packages/assets/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installAssets(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/assets', async (c) => {
    const data = query.safeParse(c.req.query());
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await shelf(db, c.get('actor'), data.data));
  });
  app.get('/api/assets/favorites', async (c) => c.json(await favorites(db, c.get('actor'))));
  app.post('/api/assets/favorites', async (c) => {
    const data = favorite.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    await setFavorite(db, c.get('actor'), data.data);
    return c.json({ ok: true });
  });
  app.post('/api/assets/renew', async (c) => {
    const data = renewalBatch.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await renewBatch(db, c.get('actor'), data.data));
  });
  app.post('/api/assets/:id/renew', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    const data = renewal.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await renew(db, c.get('actor'), id.data, data.data));
  });
  app.post('/api/assets/:id/license', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    const data = operation.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await license(db, c.get('actor'), id.data, data.data));
  });
  app.post('/api/assets/:id/download', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    const input = z
      .strictObject({ requestId: z.uuid().toLowerCase(), digest: z.string().regex(/^[a-f0-9]{64}$/) })
      .safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    const file = await deliver(db, c.get('actor'), id.data, input.data.requestId, input.data.digest);
    return new Response(file.bytes, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename).replaceAll('(', '%28').replaceAll(')', '%29')}`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
  app.get('/api/manage/assets', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await settings(db, actor.tenant));
  });
  app.post('/api/manage/assets', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = rule.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    await configure(db, actor, data.data);
    return c.json({ ok: true });
  });
}
