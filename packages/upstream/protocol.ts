import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseCny } from '../money/index.ts';

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const sourceId = z.string().regex(/^[a-z0-9_-]{1,48}$/);
const origin = z.url().refine((v) => v.startsWith('https://') && new URL(v).origin === v);
const common = { standby: z.boolean().optional(), tenant: z.uuid(), id: sourceId, origin };
const path = z
  .string()
  .max(180)
  .regex(/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/);
const field = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const pointer = z
  .string()
  .max(160)
  .regex(/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/);
const mapping = z.strictObject({
  paths: z.strictObject({ products: path, balance: path, order: path, lookup: path }),
  request: z
    .strictObject({ id: field, sku: field, price: field })
    .refine((r) => new Set(Object.values(r)).size === 3),
  products: z.strictObject({
    rows: pointer,
    sku: pointer,
    title: pointer,
    price: pointer,
    available: pointer,
  }),
  balance: pointer,
  receipt: z.strictObject({
    requestId: pointer,
    sku: pointer,
    price: pointer,
    id: pointer,
    state: pointer,
    delivery: pointer,
    paid: z.string().min(1).max(48),
    rejected: z.string().min(1).max(48).optional(),
  }),
});
export const provider = z.union([
  z.strictObject({
    ...common,
    protocol: z.literal('accthub').default('accthub'),
    key: z.string().regex(/^ah_[0-9a-f]{64}$/),
  }),
  z.strictObject({
    ...common,
    protocol: z.literal('json'),
    key: z.string().regex(/^[!-~]{8,512}$/),
    mapping,
  }),
  z.strictObject({
    ...common,
    protocol: z.literal('yunshu'),
    origin: z.literal('https://yunshutoken.com'),
    key: z.string().regex(/^ysu_[a-zA-Z0-9_-]{8,256}$/),
    skus: z.array(identifier).min(1).max(6),
    ceilingCents: z.int().min(100).max(5000000).optional(),
  }),
]);
export type Provider = z.infer<typeof provider>;
// 仅 AcctHub 使用 UUID。其他协议的商品编号保留原始大小写。
export function remoteProduct(protocol: Provider['protocol'], sku: string) {
  return protocol === 'accthub' ? sku.toLowerCase() : sku;
}
type Wire = { status: number; data: unknown };
type Intent = { remoteSku: string; remoteRequest: string; cents: string };
const cents = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const product = z.object({
  sku: identifier,
  title: z.string().min(1).max(260),
  price: z.string().regex(/^[1-9]\d{0,11}$/),
  kind: z.enum(['card', 'license']),
  available: z.int().nonnegative().max(2147483647),
});
export type Product = z.infer<typeof product>;
export function fingerprint(source: Provider) {
  if (source.protocol === 'accthub') return null;
  const spec = source.protocol === 'json' ? source.mapping : source.protocol;
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex');
}
function get(input: unknown, path: string): unknown {
  let value = input;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}
async function call(source: Provider, path: string, body?: Record<string, string>): Promise<Wire | null> {
  try {
    const form = source.protocol === 'yunshu';
    const response = await fetch(`${source.origin}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${source.key}`,
        'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      },
      body: body ? (form ? new URLSearchParams(body) : JSON.stringify(body)) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const reader = response.body?.getReader();
    if (!reader) return null;
    let size = 0,
      text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 2097152) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return { status: response.status, data: JSON.parse(text + decoder.decode()) };
  } catch {
    return null;
  }
}
const base = '/api/reseller/v1';
async function yun(source: Provider, method: string, params: Record<string, string> = {}) {
  const wire = await call(source, `/partner/v1/${method}`, params);
  return wire?.status === 200 && get(wire.data, 'code') === 200 ? get(wire.data, 'data') : null;
}
function yuan(value: unknown) {
  try {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    if (typeof value === 'number' && (value < 0 || value > 999999999999)) return;
    return String(parseCny(String(value)));
  } catch {
    return;
  }
}
export async function funds(source: Provider) {
  let value: unknown;
  if (source.protocol === 'yunshu') value = yuan(get(await yun(source, 'connect'), 'balance'));
  else {
    const custom = source.protocol === 'json';
    const wire = await call(source, custom ? source.mapping.paths.balance : `${base}/balance`);
    if (wire?.status !== 200) return null;
    if (!custom && get(wire.data, 'currency') !== 'CNY') return null;
    value = get(wire.data, custom ? source.mapping.balance : 'cents');
  }
  const result = cents.safeParse(value);
  return result.success && BigInt(result.data) <= 9223372036854775807n ? result.data : null;
}
export async function products(source: Provider): Promise<Product[] | null> {
  let rows: unknown;
  if (source.protocol === 'yunshu') {
    const tree = await yun(source, 'items');
    if (!Array.isArray(tree)) return null;
    const flat = tree.flatMap((group) => {
      const children = get(group, 'children');
      return Array.isArray(children) ? children : [];
    });
    rows = flat
      .filter(
        (item) =>
          source.skus.includes(String(get(item, 'code'))) &&
          get(item, 'status') === 1 &&
          Number(get(item, 'minimum')) <= 1
      )
      .map((item) => ({
        sku: get(item, 'code'),
        title: get(item, 'name'),
        available: get(item, 'stock'),
        price: yuan(get(item, 'user_price')),
        kind: 'card',
      }));
  } else {
    const wire = await call(
      source,
      source.protocol === 'json' ? source.mapping.paths.products : `${base}/products`
    );
    if (wire?.status !== 200) return null;
    if (source.protocol === 'json') {
      const m = source.mapping.products;
      const list = get(wire.data, m.rows);
      if (!Array.isArray(list)) return null;
      rows = list.map((item) => ({
        sku: get(item, m.sku),
        title: get(item, m.title),
        price: get(item, m.price),
        available: get(item, m.available),
        kind: 'card',
      }));
    } else rows = get(wire.data, 'products');
  }
  const parsed = z.array(product).max(10000).safeParse(rows);
  if (!parsed.success || new Set(parsed.data.map((r) => r.sku)).size !== parsed.data.length) return null;
  return parsed.data.filter((item) => item.kind === 'card');
}
export function permitted(source: Provider, sku: string, price: string) {
  if (source.protocol === 'accthub') return z.uuid().safeParse(sku).success;
  return source.protocol === 'json' || (source.skus.includes(sku) && String(source.ceilingCents) === price);
}
export async function transfer(source: Provider, intent: Intent, first: boolean): Promise<Wire | null> {
  const { remoteRequest: id, remoteSku: sku, cents } = intent;
  if (source.protocol === 'accthub')
    return first
      ? call(source, `${base}/orders`, { requestId: id, sku, expectedCents: cents })
      : call(source, `${base}/orders/${id}`);
  if (source.protocol === 'json') {
    const m = source.mapping;
    const wire = first
      ? await call(source, m.paths.order, {
          [m.request.id]: id,
          [m.request.sku]: sku,
          [m.request.price]: cents,
        })
      : await call(source, `${m.paths.lookup}/${id}`);
    if (wire?.status !== 200) return null;
    const r = m.receipt;
    const read = (name: string) => get(wire.data, name);
    if (
      r.rejected &&
      r.rejected !== r.paid &&
      read(r.state) === r.rejected &&
      read(r.requestId) === id &&
      read(r.sku) === sku &&
      read(r.price) === cents &&
      !read(r.id) &&
      !read(r.delivery)
    )
      return { status: 409, data: { code: 'NOT_ACCEPTED', requestId: id } };
    if (read(r.state) !== r.paid) return null;
    return {
      status: 200,
      data: {
        requestId: read(r.requestId),
        order: { kind: 'card', id: read(r.id), sku: read(r.sku), price: read(r.price), state: 'claimed' },
        delivery: read(r.delivery),
      },
    };
  }
  // 云枢报价不锁价，只有配置了平台侧同额硬上限的商品可以扣款。
  if (first) {
    const [stock, quote] = await Promise.all([
      yun(source, 'stock', { code: sku }),
      yun(source, 'quote', { code: sku, num: '1' }),
    ]);
    if (
      !/^[1-9]\d*$/.test(String(get(stock, 'stock'))) ||
      get(quote, 'currency_code') !== 'CNY' ||
      yuan(get(quote, 'price')) !== cents
    )
      return { status: 409, data: { code: 'PRICE_CHANGED' } };
  }
  const result = first
    ? await yun(source, 'order', {
        shared_code: sku,
        num: '1',
        contact: id.replaceAll('-', ''),
        request_no: id,
      })
    : await yun(source, 'orderStatus', { request_no: id });
  if (get(result, 'status') !== 1) return null;
  // 结果可能只回显交易号。若包含请求号、商品或币种，则不允许覆盖彼此冲突的值。
  for (const [field, expected] of Object.entries({
    request_no: id,
    shared_code: sku,
    currency_code: 'CNY',
  })) {
    const actual = get(result, field);
    if (actual !== undefined && actual !== expected) return { status: 200, data: null };
  }
  return {
    status: 200,
    data: {
      requestId: id,
      order: {
        kind: 'card',
        id: get(result, 'tradeNo'),
        sku,
        price: yuan(get(result, 'amount')),
        state: 'claimed',
      },
      delivery: get(result, 'secret'),
    },
  };
}
