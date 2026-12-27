import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { addCards } from '../store/cards.ts';
import { type Actor, Conflict } from '../store/index.ts';

type Db = PostgresJsDatabase;
const provider = z.strictObject({
  tenant: z.uuid(),
  id: z.string().regex(/^[a-z0-9_-]{1,48}$/),
  origin: z.url().refine((v) => v.startsWith('https://') && new URL(v).origin === v),
  key: z.string().regex(/^ah_[0-9a-f]{64}$/),
});
type Provider = z.infer<typeof provider>;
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
type Input = { source: string; remoteSku: string; sku: string; cents: string; requestId: string };
type Intent = Input & {
  remoteRequest: string;
  remote_id: string | null;
  state: 'unknown' | 'rejected' | 'review' | 'imported';
  origin: string;
};
const columns = sql`source,remote_sku AS "remoteSku",sku,cents::text,request_id AS "requestId",
 remote_request AS "remoteRequest",state,origin`;
export async function overview(db: Db, tenant: string) {
  const local = await db.execute(
    sql`SELECT sku,title,cost::text FROM offers WHERE tenant=${tenant} AND kind='card' ORDER BY title,sku`
  );
  const orders = await db.execute(sql`SELECT ${columns},remote_id AS "remoteId",created_at AS "createdAt"
 FROM upstream_orders WHERE tenant=${tenant} ORDER BY (state in ('unknown','review')) DESC,created_at DESC LIMIT 100`);
  return { local, orders };
}

async function call(source: Provider, path: string, body?: unknown) {
  try {
    const response = await fetch(`${source.origin}/api/reseller/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${source.key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    return { status: response.status, data: (await response.json()) as unknown };
  } catch {
    return null;
  }
}
const catalog = z.object({
  products: z.array(
    z.object({
      sku: z.uuid(),
      title: z.string(),
      price: z.string().regex(/^[1-9]\d{0,11}$/),
      kind: z.enum(['card', 'license']),
      available: z.int().nonnegative(),
    })
  ),
});
export async function products(source: Provider) {
  const result = await call(source, 'products');
  const parsed = catalog.safeParse(result?.data);
  return result?.status === 200 && parsed.success
    ? parsed.data.products.filter((v) => v.kind === 'card')
    : null;
}

function config(tenant: string, id: string, origin?: string) {
  const source = sources(tenant).find((s) => s.id === id && (!origin || s.origin === origin));
  if (!source) throw new Conflict('NOT_FOUND');
  return source;
}

async function get(db: Db, tenant: string, id: string, lock = false) {
  const [row] = await db.execute<Intent>(sql`SELECT ${columns},remote_id FROM upstream_orders
 WHERE tenant=${tenant} AND request_id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row) throw new Conflict('NOT_FOUND');
  return row;
}

// 仅首次意图创建者可发起采购。重复提交或响应中断只查询原始请求号。
export async function purchase(db: Db, actor: Actor, input: Input) {
  if (!/^[0-9a-f]{64}$/i.test(process.env.STORE_CARD_KEY ?? '')) throw new Conflict('UNAVAILABLE');
  const { tenant, buyer } = actor;
  const source = config(tenant, input.source);
  const created = await db.execute(sql`
 INSERT INTO upstream_orders (tenant,request_id,actor,source,origin,remote_sku,sku,cents)
 SELECT tenant,${input.requestId},${buyer},${source.id},${source.origin},${input.remoteSku},sku,cost
 FROM offers WHERE tenant=${tenant} AND sku=${input.sku} AND kind='card' AND cost=${input.cents}
 ON CONFLICT (tenant,request_id) DO NOTHING RETURNING request_id`);
  const intent = await get(db, tenant, input.requestId);
  if (
    intent.source !== input.source ||
    intent.remoteSku !== input.remoteSku ||
    intent.sku !== input.sku ||
    intent.cents !== input.cents ||
    intent.origin !== source.origin
  )
    throw new Conflict('REQUEST_CHANGED');
  return sync(db, tenant, intent, created.length === 1);
}
export async function recover(db: Db, tenant: string, id: string) {
  return sync(db, tenant, await get(db, tenant, id), false);
}
const receipt = z.object({
  requestId: z.uuid(),
  order: z.object({
    id: z.uuid(),
    kind: z.literal('card'),
    sku: z.uuid(),
    price: z.string(),
    state: z.literal('claimed'),
  }),
  delivery: z.string().min(1).max(2048),
});
async function sync(db: Db, tenant: string, intent: Intent, first: boolean) {
  const { requestId, remoteRequest, remoteSku, sku, cents } = intent;
  if (intent.state === 'imported' || intent.state === 'rejected') return { requestId, state: intent.state };
  const source = config(tenant, intent.source, intent.origin);
  const result = first
    ? await call(source, 'orders', { requestId: remoteRequest, sku: remoteSku, expectedCents: cents })
    : await call(source, `orders/${remoteRequest}`);
  const parsed = receipt.safeParse(result?.data);
  const failure = z
    .object({ code: z.enum(['SOLD_OUT', 'PRICE_CHANGED', 'INSUFFICIENT', 'UNAUTHORIZED', 'INVALID']) })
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
    if (first && result && [400, 401, 409].includes(result.status) && failure.success)
      return update('rejected');
    if (result?.status !== 200) return { requestId, state: row.state };
    if (
      !parsed.success ||
      parsed.data.requestId !== remoteRequest ||
      parsed.data.order.sku !== remoteSku ||
      parsed.data.order.price !== cents ||
      (row.remote_id !== null && row.remote_id !== parsed.data.order.id)
    )
      return update('review');
    const item = await tx.execute(
      sql`SELECT 1 FROM offers WHERE tenant=${tenant} AND sku=${sku} AND kind='card' AND cost=${cents} FOR UPDATE`
    );
    if (!item.length || !(await addCards(tx, tenant, sku, [parsed.data.delivery])))
      return update('review', parsed.data.order.id);
    await tx.execute(
      sql`UPDATE offers SET available=available+1,version=version+1 WHERE tenant=${tenant} AND sku=${sku}`
    );
    await post(tx, tenant, `upstream:${requestId}`, 'inventory', 'upstream_wallet', BigInt(cents));
    return update('imported', parsed.data.order.id);
  });
}
