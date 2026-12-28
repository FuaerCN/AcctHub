import { z } from 'zod';
import { api } from '../../../shop';
import { emptySourceDraft } from '../features/admin-upstream/upstream-constants';
import { getStoredLocale } from '../i18n';
import type {
  UpstreamBindingRecord,
  UpstreamExceptionOrderRecord,
  UpstreamItemRecord,
  UpstreamOrderLedgerRecord,
  UpstreamSourceInput,
  UpstreamSourceRecord,
  UpstreamSyncLogRecord,
} from '../types';
import { getAuthScope } from './http';
import { session } from './orders.api';
import { key, skuFor, yuan } from './platform';

const words = {
  'zh-CN': [
    '该操作需要由部署端配置货源。',
    '配置已变更，请刷新再试。',
    '结果尚未确认，请到采购账本核查原单。',
    '已同步目录',
    '当前仅支持逐份采购、按优先级选择同成本货源，入本地库存后交付。',
    '来源没有可绑定的同成本卡密商品。',
    '日预算',
    '已入库',
    '待核验',
    '剩余额度',
    '此队列仅管理库存采购，售后和退款请在对应订单处理。',
    '来源端点及密钥由部署端的 UPSTREAM_SOURCES 托管。可在此设置名称、启停及余额提醒。',
  ],
  'zh-TW': [
    '請由部署端設定來源。',
    '設定已變更，請重新整理。',
    '結果尚未確認，請至採購帳本核對原單。',
    '已同步目錄',
    '僅支援逐份採購，按優先順序選擇同成本來源並入庫。',
    '沒有可綁定的同成本卡密商品。',
    '每日預算',
    '已入庫',
    '待核驗',
    '剩餘額度',
    '此處僅處理庫存採購，售後及退款請在對應訂單處理。',
    '來源與金鑰由部署端 UPSTREAM_SOURCES 託管，您可設定名稱、狀態及餘額提醒。',
  ],
  en: [
    'Configure this supplier on the server.',
    'Settings changed. Refresh and retry.',
    'Result unknown. Check the original procurement request.',
    'Catalog updated',
    'Purchase one unit at a time. Equal-cost sources are tried in priority order for local inventory.',
    'No card product with the same cost.',
    'Daily budget',
    'Imported',
    'Unconfirmed',
    'Remaining',
    'Manage customer refunds and replacements on the original order.',
    'Endpoints and keys are managed through UPSTREAM_SOURCES. Edit the name, status and balance alert here.',
  ],
  ja: [
    'サーバー側で仕入先を設定してください。',
    '設定が変わりました。再読み込みしてください。',
    '結果未確認。仕入台帳で元の注文を確認してください。',
    '同期済み',
    '同一原価の仕入先から優先順に1件ずつ入庫します。',
    '同一原価のカードがありません。',
    '日次予算',
    '入庫済み',
    '確認待ち',
    '残額',
    '返金や交換は元の注文で処理してください。',
    '接続先と鍵は UPSTREAM_SOURCES で管理されます。名称、状態、残高通知を設定できます。',
  ],
  ko: [
    '서버에서 공급처를 설정하세요.',
    '설정이 변경되었습니다. 새로 고침하세요.',
    '결과 미확인. 매입 원장을 확인하세요.',
    '목록 동기화 완료',
    '같은 원가의 공급처에서 우선순위에 따라 한 건씩 입고합니다.',
    '원가가 같은 카드 상품이 없습니다.',
    '일일 예산',
    '입고',
    '확인 대기',
    '남은 한도',
    '환불 및 교환은 원래 주문에서 처리하세요.',
    '주소 및 키는 UPSTREAM_SOURCES에서 관리됩니다. 이름, 상태 및 잔액 알림을 설정하세요.',
  ],
};
export const note = (index: number) => words[getStoredLocale()][index];
export function unsupported(index = 10): never {
  throw new Error(note(index));
}
const amount = z.string().regex(/^\d+$/);
const choice = z.object({
  source: z.string(),
  remoteSku: z.string(),
  priority: z.int(),
  enabled: z.boolean(),
});
const rule = z.object({
  sku: z.uuid(),
  version: z.int(),
  at: z.string().nullable(),
  choices: z.array(choice),
});
const order = z.object({
  source: z.string(),
  sku: z.uuid(),
  remoteSku: z.string(),
  cents: amount,
  requestId: z.uuid(),
  remoteRequest: z.string(),
  localOrder: z.uuid().nullable(),
  remoteId: z.string().nullable(),
  state: z.enum(['unknown', 'review', 'imported', 'rejected']),
  createdAt: z.string(),
});
const dashboard = z.object({
  exceptions: z.array(
    z.object({ id: z.uuid(), sku: z.uuid(), title: z.string(), price: amount, cost: amount, at: z.string() })
  ),
  providers: z.array(z.object({ id: z.string(), protocol: z.string(), origin: z.string() })),
  settings: z.array(
    z.object({
      source: z.string(),
      version: z.int(),
      name: z.string(),
      enabled: z.boolean(),
      threshold: amount,
      archived: z.boolean(),
    })
  ),
  local: z.array(z.object({ sku: z.uuid(), title: z.string(), cost: amount })),
  rules: z.array(rule),
  orders: z.array(order),
  logs: z.array(
    z.object({
      id: z.int(),
      source: z.string(),
      at: z.string(),
      total: z.int(),
      sold: z.int(),
      succeeded: z.boolean(),
      duration: z.int(),
      balance: amount.nullable(),
    })
  ),
  ignored: z.array(z.object({ source: z.string(), remoteSku: z.string() })),
  budget: z.object({
    version: z.int(),
    day: z.string(),
    cents: amount,
    remaining: amount,
    held: amount,
    spent: amount,
  }),
});
const product = z.object({
  sku: z.string(),
  title: z.string(),
  price: amount,
  available: z.int(),
  kind: z.string(),
  readOnly: z.boolean().optional(),
});
type Snapshot = z.infer<typeof dashboard>;
type Rule = z.infer<typeof rule>;
type Choice = z.infer<typeof choice>;
type Item = z.infer<typeof product>;
type Binding = { rule: Rule; choice: Choice; cost: string };
type Source = { source: string; version: number; name: string; threshold: string; enabled: boolean };
const items = new Map<number, { source: string; product: Item }>();
const references = new Map<number, Binding>();
const providers = new Map<number, Source>();
const requests = new Map<number, string>();
const pending = new Map<number, string>();
const sourceId = (name: string) => key(`upstream:${getAuthScope()}:${name}`);
function lookup<T>(map: Map<number, T>, id: number) {
  const v = map.get(id);
  if (!v) unsupported(1);
  return v;
}
const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const ok = z.object({ ok: z.literal(true) });
const money = (n: number) => {
  if (!Number.isFinite(n) || n < 0 || n >= 10000000000 || Math.round(n * 100) / 100 !== n) unsupported(1);
  return String(Math.round(n * 100));
};
let reading: { scope: string; data: Promise<Snapshot> } | undefined;
function read() {
  const scope = getAuthScope();
  if (reading?.scope === scope) return reading.data;
  const data = api(dashboard, session(), '/upstream/console')
    .then((result) => {
      if (getAuthScope() !== scope) unsupported(1);
      return result;
    })
    .finally(() => {
      if (reading?.data === data) reading = undefined;
    });
  reading = { scope, data };
  return data;
}
function sourceMeta(data: Snapshot, source: string) {
  return (
    data.settings.find((s) => s.source === source) ?? {
      source,
      version: 0,
      name: source,
      threshold: '0',
      enabled: true,
    }
  );
}
type Directory = {
  standby?: { id: string; origin: string }[];
  sources: UpstreamSourceRecord[];
  logs: UpstreamSyncLogRecord[];
  summary?: { pending_orders: number; failed_orders: number };
  local?: { id: number; title: string; cost?: number; specs: [] }[];
};
export async function directory(): Promise<Directory> {
  const data = await read();
  const logs = data.logs.map((l) => ({
    id: l.id,
    source_id: sourceId(l.source),
    source_name: sourceMeta(data, l.source).name,
    trigger_type: 'manual',
    status: l.succeeded ? 'success' : 'failed',
    fetched_count: l.total,
    synced_count: l.total,
    out_of_stock_count: l.sold,
    skipped_count: 0,
    alerts: [],
    duration_ms: l.duration,
    message: l.succeeded ? note(3) : note(1),
    created_at: l.at,
  }));
  const standby = data.providers.filter((p) => data.settings.some((s) => s.source === p.id && s.archived));
  for (const p of standby) providers.set(sourceId(p.id), sourceMeta(data, p.id));
  const sources: UpstreamSourceRecord[] = data.providers
    .filter((p) => !standby.includes(p))
    .map((p) => {
      const info = sourceMeta(data, p.id);
      const id = sourceId(p.id);
      providers.set(id, info);
      const last = data.logs.find((l) => l.source === p.id);
      const bindings = data.rules.flatMap((r) => r.choices).filter((c) => c.source === p.id);
      const draft = emptySourceDraft(0);
      if (!draft.order_template || !draft.response_mapping) unsupported(1);
      return {
        ...draft,
        order_template: draft.order_template,
        response_mapping: draft.response_mapping,
        id,
        name: info.name,
        app_id: p.id,
        version: info.version,
        adapter_type:
          p.protocol === 'accthub' ? 'accthub_v1' : p.protocol === 'json' ? 'generic_json' : p.protocol,
        auth_mode: 'header_bearer',
        base_url: p.origin,
        order_url: '',
        query_order_url: '',
        balance_url: '',
        proxy_relay_url: '',
        has_api_key: true,
        status: info.enabled ? 'active' : 'paused',
        cached_balance: last?.balance ? yuan(last.balance) : null,
        low_balance_threshold: yuan(info.threshold),
        balance_updated_at: last?.balance ? last.at : null,
        auto_republish_on_restock: 0,
        auto_sync_enabled: 0,
        sync_interval_minutes: 0,
        sandbox_mode: '',
        last_sync_at: last?.at ?? null,
        last_sync_status: last ? (last.succeeded ? 'success' : 'failed') : null,
        last_sync_message: null,
        total_items: last?.total ?? 0,
        collected_items: bindings.length,
        sold_out_items: last?.sold ?? 0,
        active_bindings: bindings.filter((c) => c.enabled && info.enabled).length,
        pricing_rules: { markup_percent: 0, markup_fixed: 0, rounding: 'none', price_spike_guard_pct: 0 },
      };
    });
  return {
    sources,
    standby,
    logs,
    summary: {
      pending_orders: data.orders.filter((o) => o.state === 'unknown' || o.state === 'review').length,
      failed_orders: data.orders.filter((o) => o.state === 'rejected').length,
    },
    local: data.local.map((l) => ({ id: key(l.sku), title: l.title, cost: yuan(l.cost), specs: [] })),
  };
}

const created = z.object({ ok: z.literal(true), version: z.int() });
export async function create(input: UpstreamSourceInput, creationKey: string) {
  if (!input.app_id) unsupported(0);
  const id = sourceId(input.app_id);
  const prior = lookup(providers, id);
  const next = {
    source: prior.source,
    version: prior.version,
    name: input.name,
    enabled: input.status !== 'paused',
    threshold: money(input.low_balance_threshold ?? 0),
  };
  const result = await api(
    created,
    session(),
    '/upstream/providers',
    post({ ...next, action: 'create', creationKey })
  );
  providers.set(id, { ...next, version: result.version });
  return { ok: true, id };
}
export async function archive(id: number) {
  const { source, version } = lookup(providers, id);
  return api(ok, session(), '/upstream/providers', post({ action: 'archive', source, version }));
}
export async function configure(id: number, input: Partial<UpstreamSourceInput> & { version?: number }) {
  const info = lookup(providers, id);
  if (input.version !== undefined && input.version !== info.version) unsupported(1);
  const next = {
    source: info.source,
    version: info.version,
    name: input.name ?? info.name,
    enabled: input.status ? input.status === 'active' : info.enabled,
    threshold:
      input.low_balance_threshold === undefined ? info.threshold : money(input.low_balance_threshold),
  };
  return api(ok, session(), '/upstream/settings', post(next));
}
export async function catalog(source: number) {
  const { source: name } = lookup(providers, source);
  return api(z.array(product), session(), `/upstream/products/${encodeURIComponent(name)}`);
}
export async function balance(id: number): Promise<{
  ok: boolean;
  status: string;
  balance: number | null;
  low_balance: boolean;
  currency: string;
  error?: string;
}> {
  const info = lookup(providers, id);
  const { cents } = await api(z.object({ cents: amount }), session(), `/upstream/balance/${info.source}`);
  return {
    ok: true,
    status: 'success',
    balance: yuan(cents),
    low_balance: BigInt(cents) < BigInt(info.threshold),
    currency: 'CNY',
  };
}
export async function sync(id: number) {
  const result = await api(
    z.object({ total: z.int(), sold: z.int(), duration: z.int() }),
    session(),
    `/upstream/sync/${lookup(providers, id).source}`,
    post({})
  );
  return {
    ok: true,
    fetched_count: result.total,
    synced_count: result.total,
    out_of_stock_count: result.sold,
    skipped_count: 0,
    alerts: [] as string[],
    duration_ms: result.duration,
    message: note(3),
  };
}
function normalize(p: Item) {
  return {
    upstream_item_id: p.sku,
    raw_title: p.title,
    raw_category: p.kind,
    raw_price: yuan(p.price),
    raw_stock: p.available,
    raw_status: p.available ? 'active' : 'sold_out',
    raw_description: '',
  };
}
export async function test(id: number) {
  const rows = await catalog(id);
  return {
    ok: true,
    count: rows.length,
    balance: (await balance(id)).balance,
    preview: rows.slice(0, 10).map(normalize),
  };
}
export async function inventory(source: number) {
  const rows = await catalog(source);
  const data = await read();
  const name = lookup(providers, source).source;
  const result: UpstreamItemRecord[] = rows.map((p) => {
    const id = key(`upstream-item:${source}:${p.sku}`);
    items.set(id, { source: name, product: p });
    const route = data.rules.find((r) => r.choices.some((c) => c.source === name && c.remoteSku === p.sku));
    const local = data.local.find((l) => l.sku === route?.sku);
    const ignored = data.ignored.some((i) => i.source === name && i.remoteSku === p.sku);
    return {
      ...normalize(p),
      id,
      source_id: source,
      raw_specs: [],
      raw_payload: { ...p },
      collect_status: ignored ? 'ignored' : route ? 'collected' : 'pending',
      local_product_id: local ? key(local.sku) : null,
      target_category_id: null,
      lock_local_content: 1,
      lock_local_price: 1,
      last_seen_at: new Date().toISOString(),
      local_title: local?.title ?? null,
      local_price: null,
      local_stock: null,
      local_is_active: null,
    };
  });
  return { items: result };
}
export async function itemAction(id: number, action?: 'collect' | 'ignore' | 'reset_pending') {
  if (!action) unsupported(4);
  const { source, product: p } = lookup(items, id);
  const result = await api(
    z.object({ ok: z.literal(true), sku: z.uuid().optional() }),
    session(),
    '/upstream/items',
    post({ source, remoteSku: p.sku, expected: p.price, action })
  );
  return {
    ok: result.ok,
    local_product_id: result.sku ? key(result.sku) : undefined,
    alerts: [] as string[],
  };
}

export async function bindings(productId?: number) {
  const data = await read();
  const rows: UpstreamBindingRecord[] = [];
  for (const rule of data.rules) {
    const product = key(rule.sku);
    if (productId && product !== productId) continue;
    const local = data.local.find((l) => l.sku === rule.sku);
    if (!local) continue;
    for (const c of rule.choices) {
      const id = key(
        JSON.stringify(['binding', getAuthScope(), rule.sku, rule.version, c.source, c.remoteSku])
      );
      references.set(id, { rule, choice: c, cost: local.cost });
      const meta = sourceMeta(data, c.source);
      const provider = data.providers.find((p) => p.id === c.source);
      const sid = sourceId(c.source);
      const item = items.get(key(`upstream-item:${sid}:${c.remoteSku}`));
      rows.push({
        id,
        product_id: product,
        product_title: local.title,
        spec_id: 'default',
        source_id: sid,
        source_name: meta.name,
        adapter_type: provider?.protocol,
        source_status: meta.enabled && provider ? 'active' : 'paused',
        upstream_item_id: c.remoteSku,
        upstream_spec_id: '',
        fulfillment_mode: 'local_first',
        routing_strategy: 'priority',
        priority: c.priority,
        cached_cost: yuan(local.cost),
        cached_stock: item?.product.available ?? -1,
        is_enabled: Number(c.enabled),
        circuit_broken_reason: '',
        updated_at: rule.at ?? '',
      });
    }
  }
  return { bindings: rows };
}
type Edit = {
  priority?: number;
  is_enabled?: boolean;
  fulfillment_mode?: string;
  routing_strategy?: string;
  cached_cost?: number;
  cached_stock?: number;
  reset_circuit?: boolean;
};
function check(input: Edit) {
  if (
    (input.fulfillment_mode && input.fulfillment_mode !== 'local_first') ||
    (input.routing_strategy && input.routing_strategy !== 'priority') ||
    input.cached_cost !== undefined ||
    input.cached_stock !== undefined ||
    input.reset_circuit
  )
    unsupported(4);
}
const write = (sku: string, version: number, choices: Choice[]) =>
  api(ok, session(), '/upstream/bindings', post({ sku, version, choices }));
export async function save(
  input: Edit & {
    product_id: number;
    source_id: number;
    spec_id: string;
    upstream_spec_id?: string;
    upstream_item_id: string;
  }
) {
  check(input);
  if (input.spec_id !== 'default' || input.upstream_spec_id) unsupported(4);
  const source = lookup(providers, input.source_id).source;
  const sku = skuFor(input.product_id);
  const data = await read();
  const local = data.local.find((p) => p.sku === sku);
  const remoteSku = input.upstream_item_id;
  const item = lookup(items, key(`upstream-item:${input.source_id}:${remoteSku}`));
  if (!local || local.cost !== item.product.price || item.product.kind !== 'card') unsupported(5);
  const prior = data.rules.find((r) => r.sku === sku);
  return write(sku, prior?.version ?? 0, [
    ...(prior?.choices ?? []),
    { source, remoteSku, priority: input.priority ?? 10, enabled: input.is_enabled ?? true },
  ]);
}
export async function modify(id: number, productId: number, input?: Edit) {
  const { rule, choice } = lookup(references, id);
  if (key(rule.sku) !== productId) unsupported(1);
  if (input) check(input);
  const choices = rule.choices.flatMap((c) =>
    c !== choice
      ? [c]
      : input
        ? [{ ...c, priority: input.priority ?? c.priority, enabled: input.is_enabled ?? c.enabled }]
        : []
  );
  return write(rule.sku, rule.version, choices);
}
const states = { imported: 'succeeded', rejected: 'failed', unknown: 'timeout_unknown', review: 'pending' };
const receipt = order.pick({ requestId: true, state: true });
const recover = (requestId: string) => api(receipt, session(), `/upstream/${requestId}/recover`, post({}));
export async function pull(id: number, quantity: number) {
  const { rule, choice, cost } = lookup(references, id);
  if (quantity !== 1 || !choice.enabled) unsupported(4);
  const prior = pending.get(id);
  const requestId = prior ?? crypto.randomUUID();
  pending.set(id, requestId);
  const result = await api(
    receipt,
    session(),
    '/upstream',
    post({
      requestId,
      source: choice.source,
      remoteSku: choice.remoteSku,
      sku: rule.sku,
      cents: cost,
      bindingVersion: rule.version,
    })
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      ['RATE_LIMITED', 'STALE', 'INVALID', 'UNAVAILABLE', 'NOT_FOUND'].includes(error.message)
    ) {
      pending.delete(id);
      throw error;
    }
    return unsupported(2);
  });
  if (result.requestId !== requestId || result.state === 'review' || result.state === 'unknown')
    unsupported(2);
  pending.delete(id);
  if (result.state !== 'imported') unsupported(1);
  return { ok: true, imported: 1, upstreamOrderNo: requestId, cost: yuan(cost), cards: [] as string[] };
}
export async function ledger() {
  const data = await read();
  const rows: UpstreamOrderLedgerRecord[] = data.orders.map((o) => {
    const id = key(`procurement:${getAuthScope()}:${o.requestId}`);
    requests.set(id, o.requestId);
    return {
      id,
      local_order_no: o.localOrder ?? '',
      attempt_no: 1,
      idempotency_out_trade_no: o.remoteRequest,
      source_id: sourceId(o.source),
      source_name: sourceMeta(data, o.source).name,
      product_id: key(o.sku),
      spec_id: 'default',
      upstream_item_id: o.remoteSku,
      upstream_spec_id: '',
      quantity: 1,
      upstream_order_no: o.remoteId ?? o.requestId,
      upstream_cost: yuan(o.cents),
      status: states[o.state],
      purpose: o.localOrder ? 'manual_retry' : 'restock_pull',
      cards: [],
      error_message: '',
      local_product_title: data.local.find((l) => l.sku === o.sku)?.title,
      created_at: o.createdAt,
      updated_at: o.createdAt,
    };
  });
  return {
    upstream_orders: rows,
    exception_orders: data.exceptions.map((e): UpstreamExceptionOrderRecord => {
      const prior = rows.find((o) => o.local_order_no === e.id);
      const pending = prior?.status === 'pending' || prior?.status === 'timeout_unknown';
      return {
        id: key(e.id),
        order_no: e.id,
        user_id: null,
        product_id: key(e.sku),
        product_title: e.title,
        spec_id: 'default',
        spec_name: '',
        quantity: 1,
        total_amount: yuan(e.price),
        payment_method: 'balance',
        contact_email: '',
        status: pending ? 'upstream_pending' : 'fulfillment_failed',
        upstream_source_id: prior?.source_id ?? null,
        upstream_source_name: prior?.source_name ?? null,
        upstream_order_no: prior?.upstream_order_no ?? '',
        upstream_cost_total: yuan(e.cost),
        upstream_status: prior?.status ?? '',
        upstream_error: '',
        created_at: e.at,
      };
    }),
    budget: data.budget,
  };
}
export async function poll(id: number) {
  const requestId = lookup(requests, id);
  const result = await recover(requestId);
  if (result.requestId !== requestId) unsupported(1);
  if (result.state === 'imported' || result.state === 'rejected')
    for (const [k, v] of pending) if (v === requestId) pending.delete(k);
  return { ok: true, status: states[result.state], cards: [] as string[], errorMessage: '' };
}

export function setBudget(input: { version: number; cents: string }) {
  return api(ok, session(), '/upstream/budget', post(input));
}
export function displayBudget(cents: string) {
  return `${BigInt(cents) / 100n}.${String(BigInt(cents) % 100n).padStart(2, '0')}`;
}
export function parseBudget(raw: string) {
  if (!/^(0|[1-9]\d{0,16})(\.\d{1,2})?$/.test(raw)) unsupported(1);
  const [whole, fraction = ''] = raw.split('.');
  const value = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (value > 9223372036854775807n) unsupported(1);
  return String(value);
}

const delivery = z.object({
  status: z.string(),
  reference: z.string(),
  source: z.string(),
  cents: amount,
  mail: z.string(),
});
export async function retryOrder(id: string, source?: number) {
  const res = await api(
    delivery,
    session(),
    `/upstream/orders/${z.uuid().parse(id)}/retry`,
    post({ source: source ? lookup(providers, source).source : undefined })
  );
  if (res.status === 'failed') unsupported(1);
  return {
    ok: true,
    status: res.status,
    upstream_order_no: res.reference,
    message: res.status === 'pending' ? note(2) : '',
  };
}
export async function manual(
  id: string,
  input: { cards_text: string; upstream_order_no?: string; upstream_cost?: number }
): Promise<{ ok: boolean; status: string; mail_status: 'pending' | 'sent' | 'disabled' | 'failed' }> {
  return api(
    z.object({ ok: z.boolean(), status: z.string(), mail_status: z.enum(['disabled', 'sent', 'failed']) }),
    session(),
    `/upstream/orders/${z.uuid().parse(id)}/manual`,
    post({
      code: input.cards_text,
      source: input.upstream_order_no,
      cost: input.upstream_cost === undefined ? undefined : money(input.upstream_cost),
    })
  );
}
export async function refundOrder(id: string, compensation: boolean) {
  if (compensation) unsupported(1);
  const res = await api(
    z.object({ status: z.literal('refunded'), price: amount }),
    session(),
    `/upstream/orders/${z.uuid().parse(id)}/refund`,
    post({})
  );
  return { ok: true, refundedToWallet: true, amount: yuan(res.price) };
}
export async function replace(
  id: number,
  input: { revision: number; quantity?: number; source_id?: number; note?: string }
) {
  if ((input.quantity ?? 1) !== 1) unsupported(4);
  const res = await api(
    delivery,
    session(),
    `/upstream/tickets/${id}/replace`,
    post({
      revision: input.revision,
      note: input.note,
      source: input.source_id ? lookup(providers, input.source_id).source : undefined,
    })
  );
  return {
    ok: res.status === 'delivered',
    status: res.status,
    mailStatus: res.mail,
    errorMessage: res.status === 'failed' ? note(1) : '',
    cards: [] as string[],
    upstreamOrderNo: res.reference,
    upstreamSourceName: res.source,
    cost: yuan(res.cents),
  };
}
export async function resend(id: number) {
  return api(z.object({ mailStatus: z.string() }), session(), `/upstream/tickets/${id}/mail`, post({}));
}
