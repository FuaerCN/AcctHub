import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { command, list, openBranch } from '../../packages/branches/index.ts';
import { allowance } from '../../packages/identity/index.ts';
import { mappedSlug } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';

// 绑定域名只允许访问所属店铺，跳转分店须使用未绑定租户的可信主站。
function storefront(request: string) {
  if (!mappedSlug(request)) return '';
  const origin = process.env.STORE_ORIGIN;
  if (
    !origin ||
    !URL.canParse(origin) ||
    !origin.startsWith('https://') ||
    new URL(origin).origin !== origin ||
    mappedSlug(origin)
  )
    return null;
  return origin;
}
export function installBranches(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.get('/api/branches', async (c) => {
    const data = await list(db, c.get('actor'));
    if (!data) return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json({ ...data, origin: storefront(c.req.url) });
  });
  app.post('/api/branches', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    if (storefront(c.req.url) === null) return c.json({ code: 'UNAVAILABLE' }, 409);
    const parsed = command.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `branch:${actor.tenant}:${actor.buyer}`, 6)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    const result = await openBranch(db, actor, parsed.data);
    if (typeof result !== 'string') return c.json(result);
    return c.json({ code: result }, result === 'FORBIDDEN' ? 403 : result === 'INVALID' ? 400 : 409);
  });
}
