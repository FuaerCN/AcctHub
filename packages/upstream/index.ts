import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { addCards, assertCardKeys } from '../store/cards.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { authorized } from './access.ts';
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
  binding_key: string | null;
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
  const [row] = await db.execute<Intent>(sql`SELECT ${columns},remote_id,binding_key FROM upstream_orders
 WHERE tenant=${tenant} AND request_id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  return row;
}

async function get(db: Db, tenant: string, id: string, lock = false) {
  const row = await findIntent(db, tenant, id, lock);
  if (!row) throw new Conflict('NOT_FOUND');
  return row;
}

// 不绑定标题与展示价格，避免普通文案调整阻断收货。
const fulfillment = sql`jsonb_build_array(o.kind,o.family,o.variant,o.warranty_days,o.service_days,
  (select max(r.revision) from asset_rules r where r.tenant=o.tenant and r.sku=o.sku))`;

// 同一规则中的来源由店主确认为可替换的等价规格。绑定本地交付权益、协议和排序，不保存访问密钥。
async function binding(db: Db, tenant: string, sku: string, state: Awaited<ReturnType<typeof routeState>>) {
  const rule = state.rules.find((r) => r.sku === sku);
  if (!rule) return null;
  const [local] = await db.execute(sql`select ${fulfillment} as terms,cost::text from offers o
 where tenant=${tenant} and sku=${sku} and archived_at is null and kind='card'`);
  if (!local) return null;
  const providers = sources(tenant);
  const choices = rule.choices.map((c) => {
    const source = providers.find((p) => p.id === c.source);
    return [
      c.source,
      c.remoteSku,
      c.priority,
      c.enabled,
      source?.origin,
      source?.protocol,
      source && fingerprint(source),
    ];
  });
  return createHash('sha256')
    .update(JSON.stringify([sku, local, rule.version, choices]))
    .digest('hex');
}

// 重复提交或响应中断只查询原始请求号。明确拒绝后由店主另行确认切换。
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
  if (!(await authorized(db, tenant))) throw new Conflict('FORBIDDEN');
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

export async function purchase(
  db: Db,
  actor: Actor,
  input: Input,
  routed = false,
  target?: Target,
  previous?: Intent
) {
  const { tenant, buyer } = actor;
  // 重放优先读取原单，避免再次触发交易开关、额度和商品校验。网络调用在事务外执行。
  const { intent, first } = await db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    if (previous) {
      const [next] = await tx.execute<{ id: string }>(
        sql`select request_id as id from upstream_orders where tenant=${tenant} and fallback_of=${previous.requestId}`
      );
      if (next) return { intent: await get(tx, tenant, next.id), first: false };
      const [newer] =
        await tx.execute(sql`select 1 from upstream_orders u join upstream_orders p on u.tenant=p.tenant and u.sku=p.sku
       where p.tenant=${tenant} and p.request_id=${previous.requestId} and u.created_at>p.created_at`);
      if (newer) throw new Conflict('STALE');
    }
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
    if (!(await authorized(tx, tenant))) throw new Conflict('FORBIDDEN');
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
    // 切备校验与新意图落库之间不允许变更本地规格。
    const [locked] = await tx.execute(
      sql`select 1 from offers where tenant=${tenant} and sku=${input.sku} and kind='card' and archived_at is null and cost=${input.cents} for share`
    );
    if (!locked) throw new Conflict('STALE');
    const key = state.active
      .find((r) => r.sku === input.sku)
      ?.choices.some(
        (c) => c.source === input.source && remoteProduct(source.protocol, c.remoteSku) === remoteSku
      )
      ? await binding(tx, tenant, input.sku, state)
      : null;
    if (previous && (!key || previous.binding_key !== key)) throw new Conflict('STALE');
    await assertCardKeys(tx, tenant);
    const [inserted] = await tx.execute<Intent>(sql`
 INSERT INTO upstream_orders (tenant,request_id,actor,source,origin,remote_sku,sku,cents,routed,protocol,mapping,binding_key,fallback_of,fulfillment)
 SELECT tenant,${input.requestId},${buyer},${source.id},${source.origin},${remoteSku},sku,cost,${routed},${source.protocol},${fingerprint(source)},${key},${previous?.requestId ?? null},${fulfillment}
 FROM offers o WHERE tenant=${tenant} AND sku=${input.sku} AND kind='card' AND archived_at is null AND cost=${input.cents}
 ON CONFLICT DO NOTHING RETURNING ${columns},remote_id,binding_key`);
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

export async function alternatives(db: Db, tenant: string) {
  return db.execute(sql`select u.request_id as id,u.source,u.cents::text,o.title
 from upstream_orders u join offers o on o.tenant=u.tenant and o.sku=u.sku
 where u.tenant=${tenant} and u.state='rejected' and u.binding_key is not null
 and not exists(select from upstream_orders n where n.tenant=u.tenant and n.fallback_of=u.request_id)
 and not exists(select from upstream_orders n where n.tenant=u.tenant and n.sku=u.sku and n.created_at>u.created_at)
 order by u.created_at desc limit 30`);
}

// 只切换到同一份绑定内的后续供应商，保留原单和售后关联，不再触碰上一次扣款。
export async function fallback(db: Db, a: Actor, id: string) {
  const { tenant } = a;
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
  const prior = await get(db, tenant, id);
  const [existing] = await db.execute<{ id: string }>(
    sql`select request_id as id from upstream_orders where tenant=${tenant} and fallback_of=${id}`
  );
  if (existing) return recover(db, tenant, existing.id);
  if (prior.state !== 'rejected' || !prior.binding_key) throw new Conflict('CONFLICT');
  if (!(await authorized(db, tenant))) throw new Conflict('FORBIDDEN');
  const state = await routeState(db, tenant);
  const { sku, cents } = prior;
  if ((await binding(db, tenant, sku, state)) !== prior.binding_key) throw new Conflict('STALE');
  const choices =
    state.rules
      .find((r) => r.sku === sku)
      ?.choices.slice()
      .sort((x, y) => x.priority - y.priority) ?? [];
  const index = choices.findIndex(
    (c) => c.source === prior.source && remoteProduct(prior.protocol, c.remoteSku) === prior.remoteSku
  );
  if (index < 0) throw new Conflict('STALE');
  const [rescue] = await db.execute<{
    order: string;
    revision: number;
    ticket: number | null;
    note: string;
  }>(sql`
   select order_id as "order",revision,ticket,note from upstream_rescues where tenant=${tenant} and request_id=${id}`);
  const target = rescue ? { ...rescue, ticket: rescue.ticket ?? undefined } : undefined;
  const seen = new Set(choices.slice(0, index + 1).map((c) => c.source));
  for (const item of choices.slice(index + 1)) {
    if (
      seen.has(item.source) ||
      !state.active
        .find((r) => r.sku === sku)
        ?.choices.some((c) => c.source === item.source && c.remoteSku === item.remoteSku)
    )
      continue;
    const source = config(tenant, item.source);
    const remoteSku = remoteProduct(source.protocol, item.remoteSku);
    if (
      (source.origin === prior.origin && remoteSku === prior.remoteSku) ||
      !permitted(source, remoteSku, cents)
    )
      continue;
    const list = await products(source);
    if (!list?.some((p) => p.sku === remoteSku && p.price === cents && p.available > 0)) continue;
    const amount = await funds(source);
    if (!amount || BigInt(amount) < BigInt(cents)) continue;
    return purchase(
      db,
      a,
      { source: item.source, remoteSku, sku, cents, requestId: randomUUID() },
      true,
      target,
      prior
    );
  }
  throw new Conflict('SOLD_OUT');
}

// 短事务领取一个原号查单任务。进程退出时租约自然到期，未受理也不在后台自行发单。
export async function recoverDue(db: Db) {
  const [due] = await db.execute<{ tenant: string; id: string }>(sql`with due as (
   select tenant,request_id from upstream_orders where state='unknown' and check_at<=statement_timestamp()
   order by check_at,tenant,request_id limit 1 for update skip locked
 ) update upstream_orders u set checks=u.checks+1,
 check_at=clock_timestamp()+make_interval(secs=>least(900,60*(1+least(u.checks,14))))
 from due where u.tenant=due.tenant and u.request_id=due.request_id returning u.tenant,u.request_id as id`);
  if (due) return recover(db, due.tenant, due.id);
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
      row.state === 'unknown' &&
      ((first &&
        result &&
        failure.success &&
        result.status ===
          (failure.data.code === 'INVALID' ? 400 : failure.data.code === 'UNAUTHORIZED' ? 401 : 409)) ||
        (result?.status === 409 &&
          z
            .strictObject({ code: z.literal('NOT_ACCEPTED'), requestId: z.literal(remoteRequest) })
            .safeParse(result.data).success))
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
      sql`select pg_advisory_xact_lock(hashtextextended(${`receipt:${tenant}:${source.origin}:${receiptId}`},0))`
    );
    const [used] = await tx.execute(sql`select 1 from upstream_orders where tenant=${tenant}
      and (source=${source.id} or origin=${source.origin}) and remote_id=${receiptId} and request_id<>${requestId}`);
    if (used) return update('review');
    const item = await tx.execute(
      sql`SELECT 1 FROM offers o WHERE tenant=${tenant} AND sku=${sku} AND kind='card' AND cost=${cents} AND archived_at IS NULL AND ${fulfillment}=(SELECT fulfillment FROM upstream_orders WHERE tenant=${tenant} AND request_id=${requestId}) FOR UPDATE OF o`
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
