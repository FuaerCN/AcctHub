import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { staffChange } from '../../packages/contracts/staff.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import {
  allowance,
  authenticate,
  changePassword,
  configureFactor,
  credentials,
  logout,
  passwordSchema,
  type SignedIn,
  session,
} from '../../packages/identity/index.ts';
import { codeSchema, confirm, revoke, security } from '../../packages/identity/security.ts';
import { assign, staff } from '../../packages/identity/staff.ts';
import { mappedSlug } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';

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
  for (const action of ['register', 'login'] as const) {
    app.post(`/api/auth/${action}`, async (c) => {
      const schema =
        action === 'register'
          ? credentials.extend({ invite: z.uuid().optional() })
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
    const actor = token && (await session(platform, token));
    if (!actor) return c.json({ code: 'UNAUTHORIZED' }, 401);
    const bound = mappedSlug(c.req.url);
    if (bound && actor.slug !== bound) return c.json({ code: 'UNAUTHORIZED' }, 401);
    c.set('actor', actor);
    await withTenant(actor.tenant, next);
  });
  app.get('/api/auth/me', (c) => {
    const { buyer, email, slug, role, guest, duty } = c.get('actor') as SignedIn;
    return c.json({ buyer, email, slug, role, guest, duty: duty ?? undefined });
  });
  app.get('/api/staff', async (c) => c.json(await staff(db, c.get('actor'))));
  app.post('/api/staff', async (c) => {
    const actor = c.get('actor');
    const cmd = staffChange.safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    if (cmd.data.action !== 'accept' && actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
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
