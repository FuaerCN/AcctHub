import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { enterGuest, requestGuest } from '../../packages/identity/guest.ts';
import {
  allowance,
  credentials,
  passwordSchema,
  requestReset,
  resetPassword,
} from '../../packages/identity/index.ts';
import { codeSchema } from '../../packages/identity/security.ts';
import { enabled } from '../../packages/mail/index.ts';
import { mappedSlug } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';

const mailbox = credentials
  .pick({ email: true, slug: true })
  .extend({ lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']).default('zh-CN') });
const reset = mailbox.extend({
  reset: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-f0-9]{32}$/),
  password: passwordSchema,
  code: codeSchema.optional(),
});
export function installMail(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.post('/api/auth/guest', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!enabled()) return c.json({ code: 'NOT_FOUND' }, 404);
    const input = mailbox
      .extend({
        recover: z.boolean().default(false),
        code: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-f0-9]{24}$/)
          .optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const { slug, email, code } = input.data;
    const bound = mappedSlug(c.req.url);
    if (bound && bound !== slug) return c.json({ code: 'FORBIDDEN' }, 403);
    if (
      !(await allowance(db, 'mail:global', 120)) ||
      !(await allowance(db, ['guest', code ? 'verify' : 'send', slug, email].join(':'), code ? 8 : 2))
    )
      return c.json({ code: 'RATE_LIMITED' }, 429);
    if (!code) {
      await requestGuest(db, input.data);
      return c.json({ ok: true });
    }
    const result = await enterGuest(db, { ...input.data, code });
    return result ? c.json(result) : c.json({ code: 'UNAUTHORIZED' }, 401);
  });
  app.get('/api/auth/mail', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ enabled: enabled() });
  });
  app.post('/api/auth/mail/:action', async (c) => {
    c.header('Cache-Control', 'no-store');
    const action = c.req.param('action');
    if (!enabled() || !['request', 'reset'].includes(action)) return c.json({ code: 'NOT_FOUND' }, 404);
    const data = await c.req.json().catch(() => null);
    const parsed = (action === 'request' ? mailbox : reset).safeParse(data);
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    const input = parsed.data;
    const bound = mappedSlug(c.req.url);
    if (bound && bound !== input.slug) return c.json({ code: 'FORBIDDEN' }, 403);
    if (
      !(await allowance(db, 'mail:global', 120)) ||
      !(await allowance(db, `mail:${action}:${input.slug}:${input.email}`, action === 'request' ? 2 : 6))
    )
      return c.json({ code: 'RATE_LIMITED' }, 429);
    if (action === 'request') await requestReset(db, input);
    else if (!(await resetPassword(db, reset.parse(data)))) return c.json({ code: 'UNAUTHORIZED' }, 401);
    return c.json({ ok: true });
  });
}
