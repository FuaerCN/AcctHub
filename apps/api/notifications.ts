import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import {
  feedQuery,
  inbox,
  markRead,
  messageInput,
  setWatch,
  watches,
  watchInput,
  watchQuery,
} from '../../packages/operations/notifications.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installNotifications(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/notifications', async (c) => {
    const parsed = feedQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    c.header('Cache-Control', 'private, no-store');
    return c.json(await inbox(db, c.get('actor'), parsed.data));
  });
  app.post('/api/notifications/read', async (c) => {
    const parsed = messageInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await markRead(db, c.get('actor'), parsed.data.ids));
  });
  app.get('/api/notifications/watches', async (c) => {
    const parsed = watchQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    c.header('Cache-Control', 'private, no-store');
    return c.json(await watches(db, c.get('actor'), parsed.data));
  });
  app.post('/api/notifications/watches', async (c) => {
    const parsed = watchInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await setWatch(db, c.get('actor'), parsed.data));
  });
}
