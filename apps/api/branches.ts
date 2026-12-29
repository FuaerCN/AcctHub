import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Registration } from '../../packages/branches/collection.ts';
import {
  customization,
  customize,
  filter,
  preferences,
  prefs,
  registry,
  report,
  sales,
  updatePreferences,
} from '../../packages/branches/desk.ts';
import { activeHosts } from '../../packages/branches/governance.ts';
import { available, command, list, openBranch } from '../../packages/branches/index.ts';
import { apply, priceInput, styleInput } from '../../packages/branches/prices.ts';
import { allowance } from '../../packages/identity/index.ts';
import { hosts, mappedSlug } from '../../packages/sites/index.ts';
import { agreement, authorizeSupply, deliverSupply } from '../../packages/store/consignment.ts';
import { allocateFunds, allocation, operatingFunds } from '../../packages/store/funds.ts';
import type { Actor } from '../../packages/store/index.ts';
import { installGovernance } from './governance.ts';
import { installPrepurchase } from './prepurchase.ts';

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
export function installBranches(
  app: Hono<{ Variables: { actor: Actor } }>,
  db: PostgresJsDatabase,
  scoped: PostgresJsDatabase,
  registrations?: Registration[]
) {
  installGovernance(app, db, scoped, undefined, registrations);
  installPrepurchase(app, db);
  app.post('/api/branches/funds', async (c) => {
    const data = allocation.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await allocateFunds(db, c.get('actor'), data.data));
  });
  app.get('/api/branches/funds', async (c) => c.json(await operatingFunds(db, c.get('actor'))));
  app.post('/api/branches/consignments', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = agreement.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await authorizeSupply(db, actor, parsed.data));
  });
  app.post('/api/branches/orders/:id/deliver', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await deliverSupply(db, id.data, actor));
  });
  app.get('/api/branches/summary', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const data = await report(scoped, actor);
    return data ? c.json(data) : c.json({ code: 'FORBIDDEN' }, 403);
  });
  app.get('/api/branches/desk/:view', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const view = c.req.param('view');
    if (view === 'sales') return c.json(await sales(scoped, actor.tenant));
    if (view === 'preferences') return c.json(await preferences(scoped, actor.tenant));
    const input = filter.safeParse(c.req.query());
    if (!input.success || (view !== 'members' && view !== 'orders')) return c.json({ code: 'INVALID' }, 400);
    return c.json(await registry(scoped, actor.tenant, view, input.data));
  });
  app.post('/api/branches/desk/prices', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = priceInput.or(styleInput).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await apply(scoped, actor, input.data));
  });
  app.post('/api/branches/desk/customize', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = customization.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await customize(scoped, actor, input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
  app.post('/api/branches/desk/preferences', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = prefs.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    const row = await updatePreferences(scoped, actor.tenant, input.data);
    return row ? c.json(row) : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/branches/availability', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent' && actor.role !== 'member') return c.json({ code: 'FORBIDDEN' }, 403);
    const slug = command.shape.slug.safeParse(c.req.query('slug'));
    if (!slug.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `branch-name:${actor.tenant}:${actor.buyer}`, 30)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return c.json({ available: await available(db, slug.data) });
  });
  app.get('/api/branches', async (c) => {
    const data = await list(db, c.get('actor'));
    if (!data) return c.json({ code: 'FORBIDDEN' }, 403);
    const entries = [
      ...(await activeHosts(scoped, c.get('actor'))).map((r) => [r.hostname, r.slug]),
      ...Object.entries(hosts()),
    ];
    return c.json({
      ...data,
      items: data.items.map((row) => ({
        ...row,
        domains: entries.filter(([, slug]) => slug === row.slug).map(([name]) => name),
      })),
      origin: storefront(c.req.url),
    });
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
