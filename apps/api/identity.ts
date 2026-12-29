import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { staffChange } from '../../packages/contracts/staff.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import {
  allowance,
  authenticate,
  changePassword,
  configureFactor,
  credentials,
  displayNameSchema,
  initializeStore,
  logout,
  passwordSchema,
  resetMember,
  type SignedIn,
  session,
  setupInput,
  setupStatus,
  updateDisplayName,
} from '../../packages/identity/index.ts';
import { codeSchema, confirm, revoke, security } from '../../packages/identity/security.ts';
import { exchangeSso, issueSso, prepareSso } from '../../packages/identity/sso.ts';
import { assign, staff } from '../../packages/identity/staff.ts';
import * as vault from '../../packages/identity/vault.ts';
import { agentOrigin, mappedSlug } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { scopedReceipt } from './guest-receipts.ts';

const change = z
  .strictObject({ currentPassword: passwordSchema, newPassword: passwordSchema, code: codeSchema.optional() })
  .refine((input) => input.currentPassword !== input.newPassword);
export function installIdentity(app: Hono<{ Variables: { actor: Actor } }>, root: PostgresJsDatabase) {
  const platform = platformDatabase(root);
  const db = tenantDatabase(root);
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  const cookieName = '__Host-accthub-workbench';
  const cookieFlags = { secure: true, httpOnly: true, path: '/', sameSite: 'Lax' } as const;
  const sourceOrigin = () => {
    const origin = process.env.STORE_ORIGIN;
    return origin?.startsWith('https://') &&
      URL.canParse(origin) &&
      new URL(origin).origin === origin &&
      !mappedSlug(origin)
      ? origin
      : null;
  };
  app.post('/api/auth/sso/prepare', (c) => {
    const source = sourceOrigin(),
      target = new URL(c.req.url).origin,
      slug = mappedSlug(c.req.url);
    if (!source || !slug || agentOrigin(slug) !== target || c.req.header('Origin') !== target)
      return c.json({ code: 'FORBIDDEN' }, 403);
    const { cookie, challenge } = prepareSso();
    setCookie(c, cookieName, cookie, { ...cookieFlags, maxAge: 120 });
    return c.json({ redirect_url: `${source}/sso/callback?challenge=${challenge}` });
  });
  app.post('/api/auth/sso/exchange', async (c) => {
    const target = new URL(c.req.url).origin,
      slug = mappedSlug(c.req.url),
      cookie = getCookie(c, cookieName);
    if (
      !sourceOrigin() ||
      !slug ||
      agentOrigin(slug) !== target ||
      c.req.header('Origin') !== target ||
      !cookie
    )
      return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = z
      .strictObject({ ticket: z.string().regex(/^[0-9a-f]{64}$/) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const token = await exchangeSso(platform, slug, target, parsed.data.ticket, cookie);
    if (!token) return c.json({ code: 'UNAUTHORIZED' }, 401);
    deleteCookie(c, cookieName, cookieFlags);
    return c.json({ token });
  });
  app.get('/api/setup/status', async (c) => c.json(await setupStatus(platform)));
  app.post('/api/setup/initialize', async (c) => {
    const bound = mappedSlug(c.req.url);
    if (bound && bound !== 'main') return c.json({ code: 'FORBIDDEN' }, 403);
    if (!(await setupStatus(platform)).has_admin_secret) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = setupInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(platform, 'install:first', 6))) return c.json({ code: 'RATE_LIMITED' }, 429);
    const result = await initializeStore(platform, input.data);
    return result ? c.json(result) : c.json({ code: 'FORBIDDEN' }, 403);
  });
  for (const action of ['register', 'login'] as const) {
    app.post(`/api/auth/${action}`, async (c) => {
      const schema =
        action === 'register'
          ? credentials.extend({ invite: z.uuid().optional(), displayName: displayNameSchema.optional() })
          : credentials.extend({ code: codeSchema.optional() });
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
      const input = parsed.data;
      const bound = mappedSlug(c.req.url);
      if (bound && input.slug !== bound) return c.json({ code: 'FORBIDDEN' }, 403);
      if (
        !(await allowance(platform, 'auth:global', 240)) ||
        !(await allowance(platform, [action, input.slug, input.email].join(':')))
      ) {
        c.header('Retry-After', '60');
        return c.json({ code: 'RATE_LIMITED' }, 429);
      }
      const result = await authenticate(platform, input, action === 'register');
      if (result) return c.json(result);
      return action === 'register'
        ? c.json({ code: 'CONFLICT' }, 409)
        : c.json({ code: 'UNAUTHORIZED' }, 401);
    });
  }
  app.use('/api/*', async (c, next) => {
    const token = c.req.header('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const actor = token
      ? await session(platform, token)
      : await scopedReceipt(
          platform,
          c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1] ?? '',
          c.req.method,
          c.req.path,
          () => c.req.json().catch(() => null)
        );
    if (!actor) return c.json({ code: 'UNAUTHORIZED' }, 401);
    const bound = mappedSlug(c.req.url);
    if (bound && actor.slug !== bound) return c.json({ code: 'UNAUTHORIZED' }, 401);
    c.set('actor', actor);
    await withTenant(actor.tenant, next);
  });
  app.post('/api/auth/sso/issue', async (c) => {
    const actor = c.get('actor') as SignedIn;
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = z
      .strictObject({
        redirect_path: z.literal('/agent'),
        challenge: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const source = sourceOrigin(),
      target = agentOrigin(actor.slug);
    if (!source || !target || source !== new URL(c.req.url).origin) return c.json({ redirect_url: '/agent' });
    if (c.req.header('Origin') !== source) return c.json({ code: 'FORBIDDEN' }, 403);
    if (!parsed.data.challenge) return c.json({ redirect_url: `${target}/sso/callback?prepare=1` });
    if (!(await allowance(db, `sso:${actor.tenant}:${actor.buyer}`, 6)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    const ticket = await issueSso(db, actor, target, parsed.data.challenge);
    return ticket
      ? c.json({ redirect_url: `${target}/sso/callback#ticket=${ticket}` })
      : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.post('/api/manage/members/password', async (c) => {
    const admin = c.get('actor') as SignedIn;
    if (admin.role !== 'admin' || admin.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({ buyer: z.uuid(), version: z.int().nonnegative(), password: passwordSchema })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(platform, `password-change:${admin.tenant}:${admin.buyer}`, 10)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return (await resetMember(db, admin, input.data)) ? c.json({ ok: true }) : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/auth/me', (c) => {
    const { buyer, email, slug, role, guest, duty, displayName } = c.get('actor') as SignedIn;
    return c.json({
      buyer,
      email,
      slug,
      role,
      guest,
      displayName: displayName ?? undefined,
      duty: duty ?? undefined,
    });
  });
  app.put('/api/account/profile', async (c) => {
    const parsed = z
      .strictObject({ display_name: displayNameSchema })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return (await updateDisplayName(db, c.get('actor'), parsed.data.display_name))
      ? c.json({ ok: true, display_name: parsed.data.display_name })
      : c.json({ code: 'FORBIDDEN' }, 403);
  });
  app.get('/api/staff', async (c) => c.json(await staff(db, c.get('actor'))));
  app.post('/api/staff', async (c) => {
    const actor = c.get('actor');
    const cmd = staffChange.safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    if (cmd.data.action !== 'accept' && cmd.data.action !== 'select' && actor.role !== 'admin')
      return c.json({ code: 'FORBIDDEN' }, 403);
    return (await assign(db, actor, cmd.data)) ? c.json({ ok: true }) : c.json({ code: 'CONFLICT' }, 409);
  });
  app.post('/api/auth/logout', async (c) => {
    await logout(db, c.req.header('Authorization')?.slice(7) ?? '');
    return c.json({ ok: true });
  });
  app.post('/api/auth/password', async (c) => {
    const parsed = change.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const actor = c.get('actor');
    if (!(await allowance(db, `password:${actor.tenant}:${actor.buyer}`))) {
      c.header('Retry-After', '60');
      return c.json({ code: 'RATE_LIMITED' }, 429);
    }
    const { currentPassword, newPassword } = parsed.data;
    if (!(await changePassword(db, actor as SignedIn, currentPassword, newPassword, parsed.data.code)))
      return c.json({ code: 'UNAUTHORIZED' }, 401);
    return c.json({ ok: true });
  });
  app.use('/api/account/vault/*', async (c, next) => {
    if ((c.get('actor') as SignedIn).guest) return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/account/vault', async (c) => c.json(await vault.list(db, c.get('actor'))));
  app.post('/api/account/vault', async (c) => {
    const data = vault.batch.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    const result = await vault.add(db, c.get('actor'), data.data);
    return result ? c.json(result) : c.json({ code: 'CONFLICT' }, 409);
  });
  app.delete('/api/account/vault/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await vault.remove(db, c.get('actor'), id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.get('/api/auth/security', async (c) => c.json(await security(db, c.get('actor') as SignedIn)));
  app.delete('/api/auth/sessions/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const removed = await revoke(db, c.get('actor') as SignedIn, id.data);
    return removed ? c.json({ ok: true }) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/auth/mfa/:action', async (c) => {
    const action = c.req.param('action');
    const actor = c.get('actor') as SignedIn;
    if (!(await allowance(db, `mfa:${actor.tenant}:${actor.buyer}`)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    const data = await c.req.json().catch(() => null);
    if (action === 'confirm') {
      const v = z
        .strictObject({
          code: z
            .string()
            .trim()
            .regex(/^\d{6}$/),
        })
        .safeParse(data);
      if (!v.success) return c.json({ code: 'INVALID' }, 400);
      const result = await confirm(db, actor, v.data.code);
      return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
    }
    if (action !== 'start' && action !== 'disable') return c.json({ code: 'NOT_FOUND' }, 404);
    const parsed = z.strictObject({ password: passwordSchema, code: codeSchema.optional() }).safeParse(data);
    if (!parsed.success || (action === 'disable') !== !!parsed.data.code)
      return c.json({ code: 'INVALID' }, 400);
    const result = await configureFactor(db, actor, parsed.data.password, parsed.data.code);
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
}
