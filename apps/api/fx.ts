import type { Hono } from 'hono';
import { createSource } from '../../packages/fx/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installFx(app: Hono<{ Variables: { actor: Actor } }>, source = createSource()) {
  app.get('/api/fx', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await source());
  });
}
