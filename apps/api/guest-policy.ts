import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { mappedSlug, slugSchema } from '../../packages/sites/index.ts';
import { guestPolicy, guestSettings, setGuestPolicy } from '../../packages/store/guest-policy.ts';
import type { Actor } from '../../packages/store/index.ts';
import { createCheckoutMethods } from './guest-methods.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
export function installPublicGuestPolicy(app: App, db: PostgresJsDatabase) {
  const checkoutMethods = createCheckoutMethods();
  app.get('/api/guest/policy', async (c) => {
    c.header('Cache-Control', 'no-store');
    const slug = slugSchema.safeParse(c.req.query('slug'));
    if (!slug.success) return c.json({ code: 'INVALID' }, 400);
    const mapped = mappedSlug(c.req.url);
    if (mapped && mapped !== slug.data) return c.json({ code: 'NOT_FOUND' }, 404);
    const data = await guestPolicy(db, { slug: slug.data });
    if (!data) return c.json({ code: 'NOT_FOUND' }, 404);
    return c.json({
      enabled: !data.restricted && data.enabled,
      overrides: data.restricted ? {} : data.overrides,
      methods: data.restricted ? [] : checkoutMethods(data.tenant),
    });
  });
}
export function installGuestPolicy(app: App, db: PostgresJsDatabase) {
  app.get('/api/manage/guest-policy', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const policy = await guestPolicy(db, { tenant: actor.tenant });
    if (!policy) return c.json({ code: 'NOT_FOUND' }, 404);
    const { enabled, allowBranches, version, restricted, overrides } = policy;
    return c.json({ enabled, allowBranches, version, restricted, overrides });
  });
  app.post('/api/manage/guest-policy', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = guestSettings.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await setGuestPolicy(db, actor, input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
}
