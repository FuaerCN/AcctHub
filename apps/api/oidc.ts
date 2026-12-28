import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { allowance, session } from '../../packages/identity/index.ts';
import { codeSchema } from '../../packages/identity/security.ts';
import { begin, callback, complete, linked, permitted, provider, unlink } from '../../packages/oidc/index.ts';
import { mappedSlug, slugSchema } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';

const name = '__Host-accthub-oidc';
const flags = { secure: true, httpOnly: true, path: '/', sameSite: 'Lax' } as const;
export function installOidc(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.use('/api/oidc/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    if (
      c.req.method !== 'GET' &&
      (!c.req.header('Origin') || c.req.header('Origin') !== provider(c.req.url)?.origin)
    )
      return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/oidc/status', async (c) => {
    const p = provider(c.req.url);
    if (!p) return c.json({ enabled: false, linked: false });
    const raw = c.req.header('Authorization')?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    const user = raw ? await session(db, raw) : undefined;
    const bound = mappedSlug(c.req.url);
    if (raw && (!user || (bound && bound !== user.slug))) return c.json({ code: 'UNAUTHORIZED' }, 401);
    const slug = bound || user?.slug || c.req.query('slug') || 'main';
    return c.json({
      enabled: await permitted(db, p.origin, slug),
      linked: user ? await linked(db, user) : false,
    });
  });
  app.post('/api/oidc/start', async (c) => {
    const p = provider(c.req.url);
    if (!p) return c.json({ code: 'NOT_FOUND' }, 404);
    const input = z
      .strictObject({ slug: slugSchema, mode: z.enum(['login', 'link']) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const { mode, slug } = input.data;
    const bound = mappedSlug(c.req.url);
    if (bound && bound !== slug) return c.json({ code: 'FORBIDDEN' }, 403);
    const raw = c.req.header('Authorization')?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    const user = mode === 'link' && raw ? await session(db, raw) : undefined;
    if (mode === 'link' && (!user || user.slug !== slug)) return c.json({ code: 'UNAUTHORIZED' }, 401);
    if (!(await allowance(db, 'oidc:start', 120))) return c.json({ code: 'RATE_LIMITED' }, 429);
    const flow = await begin(db, p, slug, user);
    if (!flow) return c.json({ code: 'NOT_FOUND' }, 404);
    setCookie(c, name, flow.cookie, { ...flags, maxAge: 600 });
    return c.json({ redirect: flow.redirect });
  });
  app.get('/api/oidc/callback', async (c) => {
    const p = provider(c.req.url);
    const cookie = getCookie(c, name);
    if (!p || !cookie) return c.redirect('/?oidc=failed');
    const result = await callback(db, p, cookie, new URL(c.req.url), mappedSlug(c.req.url)).catch(() => null);
    if (!result) return c.redirect('/?oidc=failed');
    if ('ticket' in result) setCookie(c, name, result.ticket, { ...flags, maxAge: 120 });
    else deleteCookie(c, name, flags);
    return c.redirect(`/?oidc=${result.mode}&shop=${result.slug}`);
  });
  app.post('/api/oidc/complete', async (c) => {
    const p = provider(c.req.url),
      ticket = getCookie(c, name);
    if (!p || !ticket) return c.json({ code: 'UNAUTHORIZED' }, 401);
    const input = z
      .strictObject({ code: codeSchema.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `oidc:finish:${ticket}`, 6))) return c.json({ code: 'RATE_LIMITED' }, 429);
    const result = await complete(db, p, ticket, mappedSlug(c.req.url), input.data.code);
    if (!result) return c.json({ code: 'UNAUTHORIZED' }, 401);
    if ('token' in result) deleteCookie(c, name, flags);
    return c.json(result);
  });
  app.delete('/api/oidc/link', async (c) => {
    const raw = c.req.header('Authorization')?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    const user = raw ? await session(db, raw) : undefined;
    const bound = mappedSlug(c.req.url);
    if (!user || (bound && user.slug !== bound)) return c.json({ code: 'UNAUTHORIZED' }, 401);
    return (await unlink(db, user)) ? c.json({ ok: true }) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
