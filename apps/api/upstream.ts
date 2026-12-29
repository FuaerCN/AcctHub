import { randomUUID } from 'node:crypto';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { resend } from '../../packages/mail/integrations.ts';
import type { Actor } from '../../packages/store/index.ts';
import { Conflict } from '../../packages/store/index.ts';
import { restore } from '../../packages/store/rescue.ts';
import { ticketOrder } from '../../packages/support/index.ts';
import { authorized, permission, permissions, permit } from '../../packages/upstream/access.ts';
import { availability } from '../../packages/upstream/availability.ts';
import { BudgetExceeded, budgetInput, setBudget } from '../../packages/upstream/budget.ts';
import {
  consoleState,
  itemAction,
  preference,
  register,
  registered,
  registration,
  saveRule,
  settings,
  synchronize,
  updateItem,
} from '../../packages/upstream/console.ts';
import {
  alternatives,
  fallback,
  overview,
  products,
  purchase,
  recover,
  routeState,
  ruleInput,
  sourceOne,
  sources,
} from '../../packages/upstream/index.ts';
import { funds, identifier, permitted } from '../../packages/upstream/protocol.ts';
import {
  delivered,
  lockOrder,
  manual,
  recordMail,
  replacement,
  result,
  retry,
  type Target,
  warranty,
} from '../../packages/upstream/rescues.ts';

const request = z.strictObject({
  bindingVersion: z.int().min(0).optional(),
  requestId: z.uuid().toLowerCase(),
  source: z.string().regex(/^[a-z0-9_-]{1,48}$/),
  remoteSku: identifier,
  sku: z.uuid().toLowerCase(),
  cents: z.string().regex(/^[1-9]\d{0,11}$/),
});
export function installUpstream(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.use('/api/upstream/*', async (c, next) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const path = c.req.path;
    const history =
      (c.req.method === 'GET' &&
        [
          '/api/upstream',
          '/api/upstream/console',
          '/api/upstream/permissions',
          '/api/upstream/alternatives',
        ].includes(path)) ||
      /^\/api\/upstream\/[0-9a-f-]+\/recover$/i.test(path) ||
      /^\/api\/upstream\/(orders|tickets)\/[0-9a-f-]+\/(manual|refund|mail)$/i.test(path);
    if (!history && !(await authorized(db, actor.tenant))) return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/upstream/permissions', async (c) => c.json(await permissions(db, c.get('actor'))));
  app.post('/api/upstream/permissions', async (c) => {
    const input = permission.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await permit(db, c.get('actor'), input.data));
  });
  app.get('/api/upstream/alternatives', async (c) => c.json(await alternatives(db, c.get('actor').tenant)));
  app.post('/api/upstream/:requestId/fallback', async (c) => {
    const input = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await fallback(db, c.get('actor'), input.data));
    } catch (error) {
      if (error instanceof BudgetExceeded) return c.json({ code: 'RATE_LIMITED' }, 429);
      throw error;
    }
  });
  const ticket = z.coerce.number().int().positive().max(2147483647);
  async function notify(actor: Actor, order: string, requestId?: string) {
    const status = await resend(db, actor, order).then(
      (r) => r.mail_status,
      () => 'failed' as const
    );
    if (requestId) await recordMail(db, actor.tenant, requestId, status);
    return status;
  }
  async function supply(actor: Actor, target: Target, item: { sku: string; cost: string }, source?: string) {
    const { tenant } = actor;
    const snapshot = await routeState(db, tenant);
    const option = snapshot.active
      .find((r) => r.sku === item.sku)
      ?.choices.find((o) => !source || o.source === source);
    const rule = snapshot.rules.find((r) => r.sku === item.sku);
    if (!option || !rule) throw new Conflict('NOT_FOUND');
    const requestId = randomUUID();
    let receipt: Awaited<ReturnType<typeof purchase>>;
    try {
      receipt = await purchase(
        db,
        actor,
        { ...option, sku: item.sku, cents: item.cost, bindingVersion: rule.version, requestId },
        false,
        target
      );
    } catch (e) {
      if (e instanceof BudgetExceeded) throw new Conflict('UNAVAILABLE');
      throw e;
    }
    const detail = await result(db, tenant, requestId);
    const status = detail.applied
      ? 'delivered'
      : receipt.state === 'unknown' || receipt.state === 'review'
        ? 'pending'
        : 'failed';
    return {
      status,
      cents: item.cost,
      source: detail.source,
      reference: detail.remote ?? requestId,
      mail: detail.applied ? await notify(actor, target.order, requestId) : 'disabled',
    };
  }
  app.post('/api/upstream/orders/:id/retry', async (c) => {
    const actor = c.get('actor'),
      id = z.uuid().safeParse(c.req.param('id')),
      input = retry.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    const item = await db.transaction((tx) => lockOrder(tx, actor, id.data));
    return c.json(await supply(actor, { order: id.data, revision: 0, note: '' }, item, input.data.source));
  });
  app.post('/api/upstream/orders/:id/manual', async (c) => {
    const actor = c.get('actor'),
      id = z.uuid().safeParse(c.req.param('id')),
      input = manual.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    await db.transaction(async (tx) => {
      await lockOrder(tx, actor, id.data);
      await restore(tx, actor, id.data, { action: 'manual', ...input.data });
    });
    return c.json({ ok: true, status: 'delivered', mail_status: await notify(actor, id.data) });
  });
  app.post('/api/upstream/orders/:id/refund', async (c) => {
    const actor = c.get('actor'),
      id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(
      await db.transaction(async (tx) => {
        await lockOrder(tx, actor, id.data);
        return restore(tx, actor, id.data, { action: 'refund' });
      })
    );
  });
  app.post('/api/upstream/tickets/:id/replace', async (c) => {
    const actor = c.get('actor'),
      id = ticket.safeParse(c.req.param('id')),
      input = replacement.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    const { source, revision, note } = input.data;
    const item = await warranty(db, actor, id.data, revision);
    return c.json(await supply(actor, { order: item.id, ticket: id.data, revision, note }, item, source));
  });
  app.get('/api/upstream/tickets/:id/mail', async (c) => {
    const id = ticket.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const row = await delivered(db, c.get('actor').tenant, id.data);
    const { tenant } = c.get('actor');
    const info = await ticketOrder(db, tenant, id.data);
    const applied = row ? await result(db, tenant, row.request) : null;
    const active = info?.open && (await routeState(db, tenant)).active.some((r) => r.sku === info.sku);
    return c.json({
      mailStatus: row ? (row.mail ?? 'pending') : null,
      info: info
        ? {
            active: !!active,
            cost: applied?.cost ?? info.cost,
            profit: info.profit,
            source: applied?.source ?? '',
            reference: applied?.remote ?? '',
          }
        : null,
    });
  });
  app.post('/api/upstream/tickets/:id/mail', async (c) => {
    const actor = c.get('actor'),
      id = ticket.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const row = await delivered(db, actor.tenant, id.data);
    if (!row) return c.json({ code: 'NOT_FOUND' }, 404);
    return c.json({ mailStatus: row.mail === 'sent' ? 'sent' : await notify(actor, row.order, row.request) });
  });
  app.get('/api/upstream/console', async (c) => c.json(await consoleState(db, c.get('actor'))));
  app.post('/api/upstream/providers', async (c) => {
    const parsed = registration.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await register(db, c.get('actor'), parsed.data));
  });
  app.post('/api/upstream/settings', async (c) => {
    const input = preference.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await settings(db, c.get('actor'), input.data));
  });
  app.post('/api/upstream/bindings', async (c) => {
    const input = ruleInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await saveRule(db, c.get('actor'), input.data));
  });
  app.post('/api/upstream/items', async (c) => {
    const input = itemAction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await updateItem(db, c.get('actor'), input.data));
  });
  app.get('/api/upstream/balance/:source', async (c) => {
    const amount = await funds(await registered(db, c.get('actor').tenant, c.req.param('source')));
    return amount === null ? c.json({ code: 'UPSTREAM' }, 502) : c.json({ cents: amount });
  });
  app.post('/api/upstream/sync/:source', async (c) =>
    c.json(await synchronize(db, c.get('actor'), c.req.param('source')))
  );
  app.post('/api/upstream/budget', async (c) => {
    const input = budgetInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return (await setBudget(db, c.get('actor'), input.data))
      ? c.json({ ok: true })
      : c.json({ code: 'STALE' }, 409);
  });
  app.get('/api/upstream', async (c) => {
    const { tenant } = c.get('actor');
    const state = await routeState(db, tenant);
    return c.json({
      routes: state.active,
      sources: sources(tenant)
        .filter((p) => !state.settings.some((s) => s.source === p.id && s.archived))
        .map((s) => s.id),
      ...(await overview(db, tenant)),
    });
  });
  app.get('/api/upstream/products/:source', async (c) => {
    const { tenant } = c.get('actor');
    const source = sources(tenant).find((s) => s.id === c.req.param('source'));
    if (!source || (await routeState(db, tenant)).settings.some((s) => s.source === source.id && s.archived))
      return c.json({ code: 'NOT_FOUND' }, 404);
    const data = await products(source);
    return data
      ? c.json(data.map((p) => (permitted(source, p.sku, p.price) ? p : { ...p, readOnly: true })))
      : c.json({ code: 'UPSTREAM' }, 502);
  });
  app.get('/api/upstream/availability', async (c) => c.json(await availability(db, c.get('actor').tenant)));
  app.post('/api/upstream/route', async (c) => {
    const cmd = request
      .pick({ requestId: true, sku: true, cents: true })
      .extend({ fallback: z.literal(true).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    try {
      const { fallback: retry, ...input } = cmd.data;
      const actor = c.get('actor');
      const result = await sourceOne(db, actor, input);
      return c.json(
        retry && result.state === 'rejected' ? await fallback(db, actor, input.requestId) : result
      );
    } catch (error) {
      if (error instanceof BudgetExceeded) return c.json({ code: 'RATE_LIMITED' }, 429);
      throw error;
    }
  });
  app.post('/api/upstream', async (c) => {
    const parsed = request.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await purchase(db, c.get('actor'), parsed.data));
    } catch (error) {
      if (error instanceof BudgetExceeded) return c.json({ code: 'RATE_LIMITED' }, 429);
      throw error;
    }
  });
  app.post('/api/upstream/:requestId/recover', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('requestId'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await recover(db, c.get('actor').tenant, id.data));
  });
}
