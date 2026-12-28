import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { change } from '../store/catalog.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { failedOrders } from '../store/rescue.ts';
import { lockBudget } from './budget.ts';
import { overview, routeState, type ruleInput, sources } from './index.ts';
import { funds, identifier, permitted, products, remoteProduct, sourceId } from './protocol.ts';

export const preference = z.strictObject({
  source: sourceId,
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  threshold: z.string().regex(/^(0|[1-9]\d{0,11})$/),
  version: z.int().min(0).max(2147483646),
});
export const itemAction = z.strictObject({
  source: sourceId,
  remoteSku: identifier,
  action: z.enum(['collect', 'ignore', 'reset_pending']),
  expected: z.string().regex(/^[1-9]\d{0,11}$/),
});
export function configured(tenant: string, id: string) {
  const source = sources(tenant).find((s) => s.id === id);
  if (!source) throw new Conflict('NOT_FOUND');
  return source;
}
export async function registered(db: Db, tenant: string, id: string) {
  const state = await routeState(db, tenant);
  if (state.settings.some((s) => s.source === id && s.archived)) throw new Conflict('NOT_FOUND');
  return configured(tenant, id);
}
export const registration = z.discriminatedUnion('action', [
  preference.extend({ action: z.literal('create'), creationKey: z.uuid() }),
  preference.pick({ source: true, version: true }).extend({ action: z.literal('archive') }),
]);
export async function register(db: Db, actor: Actor, input: z.infer<typeof registration>) {
  const { tenant, buyer } = actor;
  const { source, version } = input;
  configured(tenant, source);
  return db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    const state = await routeState(tx, tenant);
    const prior = state.settings.find((s) => s.source === source) ?? {
      version: 0,
      name: source,
      archived: false,
      threshold: '0',
    };
    if (input.action === 'create') {
      const [existing] = await tx.execute(
        sql`SELECT source,version,name,enabled,threshold::text AS threshold FROM upstream_source_settings WHERE tenant=${tenant} AND creation_key=${input.creationKey}`
      );
      if (existing) {
        if (
          existing.source !== source ||
          existing.name !== input.name ||
          existing.enabled !== input.enabled ||
          existing.threshold !== input.threshold
        )
          throw new Conflict('REQUEST_CHANGED');
        if (existing.version !== prior.version) throw new Conflict('STALE');
        return { ok: true, version: prior.version };
      }
    }
    if (prior.version !== version || prior.archived !== (input.action === 'create'))
      throw new Conflict('STALE');
    if (input.action === 'archive') {
      if (state.rules.some((r) => r.choices.some((c) => c.source === source))) throw new Conflict('CONFLICT');
      const [open] = await tx.execute(
        sql`SELECT 1 FROM upstream_orders WHERE tenant=${tenant} AND source=${source} AND state in ('unknown','review') LIMIT 1`
      );
      if (open) throw new Conflict('CONFLICT');
    }
    const next = input.action === 'create' ? input : { ...prior, enabled: false, creationKey: null };
    await tx.execute(sql`INSERT INTO upstream_source_settings(tenant,actor,source,name,enabled,threshold,version,archived,creation_key)
 VALUES(${tenant},${buyer},${source},${next.name},${next.enabled},${next.threshold},${version + 1},${input.action === 'archive'},${next.creationKey})`);
    return { ok: true, version: version + 1 };
  });
}
export function settings(db: Db, actor: Actor, input: z.infer<typeof preference>) {
  const { tenant, buyer } = actor;
  configured(tenant, input.source);
  return db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    const state = await routeState(tx, tenant);
    if (state.settings.some((s) => s.source === input.source && s.archived)) throw new Conflict('NOT_FOUND');
    if ((state.settings.find((s) => s.source === input.source)?.version ?? 0) !== input.version)
      throw new Conflict('STALE');
    await tx.execute(sql`INSERT INTO upstream_source_settings(tenant,actor,source,name,enabled,threshold,version)
      VALUES(${tenant},${buyer},${input.source},${input.name},${input.enabled},${input.threshold},${input.version + 1})`);
    return { ok: true };
  });
}

export function saveRule(db: Db, actor: Actor, input: z.infer<typeof ruleInput>) {
  const { tenant, buyer } = actor;
  const { sku, version, choices } = input;
  return db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    const state = await routeState(tx, tenant);
    if (choices.some((c) => state.settings.some((s) => s.source === c.source && s.archived)))
      throw new Conflict('NOT_FOUND');
    const previous = state.rules.find((r) => r.sku === sku);
    if ((previous?.version ?? 0) !== version) throw new Conflict('STALE');
    const [local] = await tx.execute<{ cost: string }>(
      sql`SELECT cost::text FROM offers WHERE tenant=${tenant} AND sku=${sku} AND kind='card'`
    );
    if (!local) throw new Conflict('NOT_FOUND');
    const seen = new Set<string>();
    for (const choice of choices) {
      const source = configured(tenant, choice.source);
      const remote = remoteProduct(source.protocol, choice.remoteSku);
      const id = `${source.id}:${remote}`;
      if (seen.has(id) || !permitted(source, remote, local.cost)) throw new Conflict('INVALID');
      seen.add(id);
    }
    await tx.execute(sql`INSERT INTO upstream_route_changes(tenant,actor,sku,version,choices)
      VALUES(${tenant},${buyer},${sku},${version + 1},${JSON.stringify(choices)}::jsonb)`);
    return { ok: true, version: version + 1 };
  });
}

export function consoleState(db: Db, actor: Actor) {
  const { tenant } = actor;
  return db.transaction(
    async (tx) => {
      const state = await routeState(tx, tenant);
      const providers = sources(tenant).map(({ id, protocol, origin }) => ({ id, protocol, origin }));
      const logs =
        await tx.execute(sql`SELECT id,source,created_at AS at,duration_ms AS duration,total,sold_out AS sold,succeeded,balance::text
      FROM upstream_sync_logs WHERE tenant=${tenant} ORDER BY id DESC LIMIT 100`);
      const ignored = await tx.execute(
        sql`SELECT source,remote_sku AS "remoteSku" FROM upstream_item_settings WHERE tenant=${tenant} AND ignored`
      );
      return {
        ...state,
        ...(await overview(tx, tenant)),
        providers,
        logs,
        ignored,
        exceptions: await failedOrders(tx, tenant),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
export async function synchronize(db: Db, actor: Actor, id: string) {
  const { tenant, buyer } = actor;
  const source = await registered(db, tenant, id);
  const started = Date.now();
  const items = await products(source);
  const balance = await funds(source);
  const duration = Math.max(0, Date.now() - started);
  const sold = items?.filter((i) => i.available === 0).length ?? 0;
  await db.execute(sql`INSERT INTO upstream_sync_logs(tenant,actor,source,duration_ms,total,sold_out,succeeded,balance)
    VALUES(${tenant},${buyer},${id},${duration},${items?.length ?? 0},${sold},${items !== null},${balance})`);
  if (!items) throw new Conflict('UNAVAILABLE');
  return { total: items.length, sold, balance, duration };
}
export async function updateItem(db: Db, actor: Actor, input: z.infer<typeof itemAction>) {
  const { tenant, buyer } = actor;
  const source = await registered(db, tenant, input.source);
  const remote = remoteProduct(source.protocol, input.remoteSku);
  const product =
    input.action === 'collect'
      ? (await products(source))?.find((p) => remoteProduct(source.protocol, p.sku) === remote)
      : null;
  return db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    await registered(tx, tenant, input.source);
    let sku: string | undefined;
    if (input.action === 'collect') {
      if (product?.kind !== 'card' || !permitted(source, remote, product.price))
        throw new Conflict('UNAVAILABLE');
      if (product.price !== input.expected) throw new Conflict('PRICE_CHANGED');
      const state = await routeState(tx, tenant);
      if (state.settings.some((s) => s.source === source.id && !s.enabled)) throw new Conflict('UNAVAILABLE');
      if (
        state.rules.some((r) =>
          r.choices.some(
            (c) => c.source === source.id && remoteProduct(source.protocol, c.remoteSku) === remote
          )
        )
      )
        throw new Conflict('DUPLICATE');
      const created = await change(tx, actor, {
        mode: 'create',
        kind: 'card',
        item: {
          title: product.title.slice(0, 160),
          price: product.price,
          cost: product.price,
          available: 0,
          published: false,
        },
      });
      sku = created.sku;
      await saveRule(tx, actor, {
        sku,
        version: 0,
        choices: [{ source: source.id, remoteSku: remote, priority: 10, enabled: true }],
      });
    }
    await tx.execute(sql`INSERT INTO upstream_item_settings(tenant,actor,source,remote_sku,ignored)
      VALUES(${tenant},${buyer},${source.id},${remote},${input.action === 'ignore'})
      ON CONFLICT(tenant,source,remote_sku) DO UPDATE SET actor=excluded.actor,ignored=excluded.ignored,created_at=clock_timestamp()`);
    return { ok: true, sku };
  });
}
