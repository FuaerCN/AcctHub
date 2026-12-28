import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { addCards, assertCardKeys } from '../store/cards.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { BudgetExceeded, budget, lockBudget } from './budget.ts';
import { apply, plan, type Target } from './rescues.ts';

type Db = PostgresJsDatabase;

import {
  fingerprint,
  funds,
  identifier,
  type Provider,
  permitted,
  products,
  provider,
  remoteProduct,
  sourceId,
  transfer,
} from './protocol.ts';

export { products };
export function sources(tenant: string) {
  try {
    const values = z
      .array(provider)
      .parse(JSON.parse(process.env.UPSTREAM_SOURCES ?? '[]'))
      .filter((v) => v.tenant === tenant);
    if (new Set(values.map((v) => v.id)).size === values.length) return values;
  } catch {
    /* 配置错误时禁止请求，也不向错误信息拼接环境变量。 */
  }
  throw new Error('上游配置无效');
}
const route = z.strictObject({
  tenant: z.uuid(),
  sku: z.uuid(),
  choices: z
    .array(z.strictObject({ source: sourceId, remoteSku: identifier }))
    .min(1)
    .max(4),
});
export function routes(tenant: string) {
  const entries = z
    .array(route)
    .parse(JSON.parse(process.env.UPSTREAM_ROUTES || '[]'))
    .filter((r) => r.tenant === tenant);
  if (new Set(entries.map((v) => v.sku)).size !== entries.length) throw new Error('采购规则重复');
  return entries.map(({ sku, choices }) => ({ sku, choices }));
}

export const choice = z.strictObject({
  source: sourceId,
  remoteSku: identifier,
  priority: z.int().min(0).max(99999),
  enabled: z.boolean(),
});
export const ruleInput = z.strictObject({
  sku: z.uuid().toLowerCase(),
  version: z.int().min(0).max(2147483646),
  choices: z.array(choice).max(4),
});
export async function routeState(db: Db, tenant: string) {
  const rules = new Map<string, z.infer<typeof ruleInput> & { at: string | null }>();
  for (const r of routes(tenant))
    rules.set(r.sku, {
      sku: r.sku,
      version: 0,
      at: null,
      choices: r.choices.map((c, i) => ({ ...c, enabled: true, priority: (i + 1) * 10 })),
    });
  const rows = await db.execute<{ sku: string; version: number; choices: unknown; at: string }>(sql`
    SELECT DISTINCT ON(sku) sku,version,choices,created_at AS at FROM upstream_route_changes
    WHERE tenant=${tenant} ORDER BY sku,version DESC`);
  for (const row of rows) rules.set(row.sku, { ...row, choices: z.array(choice).parse(row.choices) });
  const settings = await db.execute<{
    source: string;
    version: number;
    name: string;
    enabled: boolean;
    threshold: string;
    archived: boolean;
  }>(sql`
    SELECT DISTINCT ON(source) source,version,name,enabled,threshold::text,archived FROM upstream_source_settings
    WHERE tenant=${tenant} ORDER BY source,version DESC`);
  const catalog = sources(tenant);
  for (const source of catalog)
    if (source.standby && !settings.some((s) => s.source === source.id))
      settings.push({
        source: source.id,
        version: 0,
        name: source.id,
        threshold: '0',
        archived: true,
        enabled: false,
      });
  const available = new Set(catalog.map((s) => s.id));
  for (const s of settings) if (!s.enabled) available.delete(s.source);
  const active = Array.from(rules.values(), (r) => ({
    sku: r.sku,
    choices: r.choices
      .filter((c) => c.enabled && available.has(c.source))
      .sort((a, b) => a.priority - b.priority)
      .map(({ source, remoteSku }) => ({ source, remoteSku })),
  })).filter((r) => r.choices.length);
  return { rules: [...rules.values()], settings, active };
}

type Input = {
  source: string;
  remoteSku: string;
  sku: string;
  cents: string;
  requestId: string;
  bindingVersion?: number;
};
type Intent = Input & {
  protocol: Provider['protocol'];
  mapping: string | null;
  routed: boolean;
  remoteRequest: string;
  remote_id: string | null;
  state: 'unknown' | 'rejected' | 'review' | 'imported';
  origin: string;
};
const columns = sql`protocol,mapping,routed,source,remote_sku AS "remoteSku",sku,cents::text,request_id AS "requestId",
 remote_request AS "remoteRequest",state,origin`;
export async function overview(db: Db, tenant: string) {
  const local = await db.execute(
    sql`SELECT sku,title,cost::text FROM offers WHERE tenant=${tenant} AND kind='card' ORDER BY title,sku`
  );
  const orders =
    await db.execute(sql`SELECT ${columns},remote_id AS "remoteId",created_at AS "createdAt",(select r.order_id from upstream_rescues r where r.tenant=upstream_orders.tenant and r.request_id=upstream_orders.request_id) as "localOrder"
 FROM upstream_orders WHERE tenant=${tenant} ORDER BY (state in ('unknown','review')) DESC,created_at DESC LIMIT 100`);
  return {
    local,
    orders: orders.map(({ mapping, origin, ...order }) => order),
    budget: await budget(db, tenant),
  };
}

function config(tenant: string, id: string, origin?: string) {
  const source = sources(tenant).find((s) => s.id === id && (!origin || s.origin === origin));
  if (!source) throw new Conflict('NOT_FOUND');
  return source;
}

async function findIntent(db: Db, tenant: string, id: string, lock = false): Promise<Intent | undefined> {
  const [row] = await db.execute<Intent>(sql`SELECT ${columns},remote_id FROM upstream_orders
 WHERE tenant=${tenant} AND request_id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  return row;
}

async function get(db: Db, tenant: string, id: string, lock = false) {
  const row = await findIntent(db, tenant, id, lock);
  if (!row) throw new Conflict('NOT_FOUND');
  return row;
}

// 仅首次意图创建者可发起采购。重复提交或响应中断只查询原始请求号。
// 只在外部下单前选源。发单后仅按原号核查，绝不转移至其他来源。
export async function sourceOne(db: Db, actor: Actor, cmd: Pick<Input, 'sku' | 'requestId' | 'cents'>) {
  const { tenant } = actor;
  // 同一快照判断重放与预算，不能因已提交的原单占满预算而阻断核对。
  const prior = await db.transaction(
    async (tx) => {
      const existing = await findIntent(tx, tenant, cmd.requestId);
      if (!existing && BigInt((await budget(tx, tenant)).remaining) < BigInt(cmd.cents))
        throw new BudgetExceeded();
      return existing;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
  function replay(row: Intent) {
    if (!row.routed || row.sku !== cmd.sku || row.cents !== cmd.cents) throw new Conflict('REQUEST_CHANGED');
    return sync(db, tenant, row, false);
  }
  if (prior) return replay(prior);
  const choices = (await routeState(db, tenant)).active.find((r) => r.sku === cmd.sku)?.choices;
  if (!choices) throw new Conflict('NOT_FOUND');
  const candidates = await Promise.all(
    choices.map(async (item) => {
      const supplier = config(tenant, item.source);
      const [list, amount] = await Promise.all([products(supplier), funds(supplier)]);
      if (!amount || BigInt(amount) < BigInt(cmd.cents)) return null;
      const product = list?.find((p) => p.sku === remoteProduct(supplier.protocol, item.remoteSku));
      return product &&
        permitted(supplier, item.remoteSku, cmd.cents) &&
        product.price === cmd.cents &&
        product.available > 0
        ? item
        : null;
    })
  );
  const selected = candidates.find((v) => v !== null);
  if (!selected) {
    // 查询期间同号请求可能已经购买最后一份，优先恢复已提交的意图。
    const current = await findIntent(db, tenant, cmd.requestId);
    if (current) return replay(current);
    throw new Conflict('SOLD_OUT');
  }
  return purchase(db, actor, { ...cmd, ...selected }, true);
}

export async function purchase(db: Db, actor: Actor, input: Input, routed = false, target?: Target) {
  const { tenant, buyer } = actor;
  // 重放优先读取原单，避免再次触发交易开关、额度和商品校验。网络调用在事务外执行。
  const { intent, first } = await db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    const prior = await findIntent(tx, tenant, input.requestId);
    if (prior) {
      if (
        prior.routed !== routed ||
        prior.sku !== input.sku ||
        prior.cents !== input.cents ||
        (!routed &&
          (prior.source !== input.source ||
            remoteProduct(prior.protocol, prior.remoteSku) !==
              remoteProduct(prior.protocol, input.remoteSku)))
      )
        throw new Conflict('REQUEST_CHANGED');
      return { intent: prior, first: false };
    }
    const source = config(tenant, input.source);
    const remoteSku = remoteProduct(source.protocol, input.remoteSku);
    const state = await routeState(tx, tenant);
    if (state.settings.some((s) => s.source === input.source && !s.enabled))
      throw new Conflict('UNAVAILABLE');
    if (
      input.bindingVersion !== undefined &&
      state.rules.find((r) => r.sku === input.sku)?.version !== input.bindingVersion
    )
      throw new Conflict('STALE');
    if (
      (routed || input.bindingVersion !== undefined) &&
      !state.active
        .find((r) => r.sku === input.sku)
        ?.choices.some(
          (c) => c.source === input.source && remoteProduct(source.protocol, c.remoteSku) === remoteSku
        )
    )
      throw new Conflict('STALE');
    if (!permitted(source, remoteSku, input.cents)) throw new Conflict('UNAVAILABLE');
    await assertCardKeys(tx, tenant);
    const [inserted] = await tx.execute<Intent>(sql`
 INSERT INTO upstream_orders (tenant,request_id,actor,source,origin,remote_sku,sku,cents,routed,protocol,mapping)
 SELECT tenant,${input.requestId},${buyer},${source.id},${source.origin},${remoteSku},sku,cost,${routed},${source.protocol},${fingerprint(source)}
 FROM offers WHERE tenant=${tenant} AND sku=${input.sku} AND kind='card' AND cost=${input.cents}
 ON CONFLICT DO NOTHING RETURNING ${columns},remote_id`);
    if (!inserted) throw new Conflict('CONFLICT');
    if (target) await plan(tx, actor, input.requestId, input.sku, target);
    const current = await budget(tx, tenant);
    if (BigInt(current.spent) + BigInt(current.held) > BigInt(current.cents)) throw new BudgetExceeded();
    return { intent: inserted, first: true };
  });
  return sync(db, tenant, intent, first);
}

export async function recover(db: Db, tenant: string, id: string) {
  return sync(db, tenant, await get(db, tenant, id), false);
}
const receipt = z.object({
  requestId: z.uuid(),
  order: z.object({
    id: identifier,
    kind: z.literal('card'),
    sku: identifier,
    price: z.string(),
    state: z.literal('claimed'),
  }),
  delivery: z
    .string()
    .min(1)
    .max(2048)
    .refine((s) => s.trim().length > 0 && !s.includes('\0')),
});
async function sync(db: Db, tenant: string, intent: Intent, first: boolean) {
  const { requestId, remoteRequest, remoteSku, sku, cents } = intent;
  if (intent.state === 'imported' || intent.state === 'rejected') return { requestId, state: intent.state };
  const source = config(tenant, intent.source, intent.origin);
  if (intent.protocol !== source.protocol || intent.mapping !== fingerprint(source))
    throw new Conflict('REQUEST_CHANGED');
  const result = await transfer(source, intent, first);
  const parsed = receipt.safeParse(result?.data);
  const failure = z
    .strictObject({ code: z.enum(['SOLD_OUT', 'PRICE_CHANGED', 'INSUFFICIENT', 'UNAUTHORIZED', 'INVALID']) })
    .safeParse(result?.data);
  return db.transaction(async (tx) => {
    const row = await get(tx, tenant, requestId, true);
    if (row.state === 'imported' || row.state === 'rejected') return { requestId, state: row.state };
    const update = async (state: Intent['state'], remoteId = row.remote_id) => {
      await tx.execute(sql`UPDATE upstream_orders SET state=${state},remote_id=${remoteId ?? null},
     imported_at=CASE WHEN ${state}::text='imported' THEN clock_timestamp() END
     WHERE tenant=${tenant} AND request_id=${requestId}`);
      return { requestId, state };
    };
    if (
      first &&
      row.state === 'unknown' &&
      result &&
      failure.success &&
      result.status ===
        (failure.data.code === 'INVALID' ? 400 : failure.data.code === 'UNAUTHORIZED' ? 401 : 409)
    )
      return update('rejected');
    if (result?.status !== 200) return { requestId, state: row.state };
    if (
      !parsed.success ||
      (source.protocol === 'accthub' && !z.uuid().safeParse(parsed.data.order.id).success) ||
      parsed.data.requestId !== remoteRequest ||
      remoteProduct(source.protocol, parsed.data.order.sku) !== remoteProduct(source.protocol, remoteSku) ||
      parsed.data.order.price !== cents ||
      (row.remote_id !== null && row.remote_id !== parsed.data.order.id)
    )
      return update('review');
    // 两个并发采购可能收到同一个供应商流水。先串行核实归属，避免重复入库或触发唯一键异常。
    const receiptId = parsed.data.order.id;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`receipt:${tenant}:${source.id}:${receiptId}`},0))`
    );
    const [used] = await tx.execute(sql`select 1 from upstream_orders where tenant=${tenant}
      and source=${source.id} and remote_id=${receiptId} and request_id<>${requestId}`);
    if (used) return update('review');
    const item = await tx.execute(
      sql`SELECT 1 FROM offers WHERE tenant=${tenant} AND sku=${sku} AND kind='card' AND cost=${cents} FOR UPDATE`
    );
    if (
      !item.length ||
      !(await addCards(tx, tenant, sku, [parsed.data.delivery], {
        source: source.id,
        upstreamRequest: requestId,
      }))
    )
      return update('review', parsed.data.order.id);
    await tx.execute(
      sql`UPDATE offers SET available=available+1,version=version+1 WHERE tenant=${tenant} AND sku=${sku}`
    );
    await post(tx, tenant, `upstream:${requestId}`, 'inventory', 'upstream_wallet', BigInt(cents));
    await apply(tx, tenant, requestId);
    return update('imported', parsed.data.order.id);
  });
}
