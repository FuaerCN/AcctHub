import { getAuthScope } from '../../apps/web/classic/src/api/http';
import { key, yuan } from '../../apps/web/classic/src/api/platform';
import {
  type UpstreamBindingRecord,
  type UpstreamItemRecord,
  type UpstreamOrderLedgerRecord,
  type UpstreamSourceInput,
  type UpstreamSourceRecord,
  type UpstreamSyncLogRecord,
  upstreamApi,
} from '../../apps/web/classic/src/api/upstream.api';
import { note, unsupported } from '../../apps/web/classic/src/api/upstream-console';
import { emptySourceDraft } from '../../apps/web/classic/src/features/admin-upstream/upstream-constants';
import { products } from './products';

// 演示站仅在当前标签页内维护采购，不保留输入的凭据，也不发起对外请求。
function provider(id: number, name: string, input?: Partial<UpstreamSourceInput>): UpstreamSourceRecord {
  const draft = emptySourceDraft(1);
  if (!draft.order_template || !draft.response_mapping) unsupported(1);
  return {
    ...draft,
    app_id: '',
    proxy_relay_url: '',
    auth_header: 'Authorization',
    auth_prefix: 'Bearer ',
    order_template: draft.order_template,
    response_mapping: draft.response_mapping,
    id,
    name,
    base_url: '',
    order_url: '',
    balance_url: '',
    query_order_url: '',
    adapter_type: 'mock_sandbox',
    auth_mode: 'header_bearer',
    cached_balance: 500,
    auto_republish_on_restock: 1,
    auto_sync_enabled: 0,
    last_sync_at: null,
    last_sync_status: null,
    last_sync_message: null,
    balance_updated_at: null,
    total_items: products.length,
    collected_items: 0,
    sold_out_items: products.filter((p) => p.available === 0).length,
    status: input?.status ?? 'active',
    low_balance_threshold: input?.low_balance_threshold ?? 100,
    sandbox_mode: input?.sandbox_mode ?? 'normal',
  };
}
const now = () => new Date().toISOString();
function initial(scope: string) {
  return {
    scope,
    next: 3,
    sources: [provider(1, '星尘数字供应站'), provider(2, '云端席位供应站')],
    logs: [] as UpstreamSyncLogRecord[],
    items: [] as UpstreamItemRecord[],
    bindings: [] as UpstreamBindingRecord[],
    orders: [] as UpstreamOrderLedgerRecord[],
    version: 0,
    cents: '100000',
    spent: 0n,
  };
}
let current = initial('');
function state() {
  const scope = getAuthScope() + now().slice(0, 10);
  if (current.scope !== scope) current = initial(scope);
  return current;
}
function find<T extends { id: number }>(rows: T[], id: number) {
  return rows.find((r) => r.id === id) ?? unsupported(1);
}
function catalog(id: number) {
  const s = state();
  find(s.sources, id);
  if (!s.items.some((i) => i.source_id === id))
    for (const p of products) {
      s.items.push({
        id: s.next++,
        source_id: id,
        upstream_item_id: p.sku,
        raw_title: p.title,
        raw_category: p.category ?? '',
        raw_price: yuan(p.price),
        raw_stock: p.available,
        raw_status: p.available ? 'active' : 'sold_out',
        raw_description: p.description ?? '',
        raw_specs: [],
        raw_payload: { ...p },
        collect_status: 'pending',
        local_product_id: null,
        target_category_id: null,
        lock_local_content: 1,
        lock_local_price: 1,
        last_seen_at: now(),
        local_title: null,
        local_price: null,
        local_stock: null,
        local_is_active: null,
      });
    }
  return s.items.filter((i) => i.source_id === id);
}
const demo: Partial<typeof upstreamApi> = {
  async listSources() {
    const s = state();
    return structuredClone({
      sources: s.sources.map((p) => ({
        ...p,
        active_bindings: s.bindings.filter((b) => b.source_id === p.id && b.is_enabled).length,
        collected_items: s.items.filter((i) => i.source_id === p.id && i.collect_status === 'collected')
          .length,
      })),
      logs: s.logs,
      summary: { pending_orders: 0, failed_orders: 0 },
      local: products.map((p) => ({ id: key(p.sku), title: p.title, specs: [] as [] })),
    });
  },
  async createSource(input) {
    const s = state(),
      id = s.next++;
    s.sources.push(provider(id, input.name, input));
    return { id, ok: true };
  },
  async updateSource(id, input) {
    const s = state(),
      p = find(s.sources, id);
    p.name = input.name ?? p.name;
    p.status = input.status ?? p.status;
    p.low_balance_threshold = input.low_balance_threshold ?? p.low_balance_threshold;
    p.sandbox_mode = input.sandbox_mode ?? p.sandbox_mode;
    return { ok: true };
  },
  async deleteSource(id) {
    const s = state();
    s.sources = s.sources.filter((p) => p.id !== id);
    s.bindings = s.bindings.filter((b) => b.source_id !== id);
    s.items = s.items.filter((i) => i.source_id !== id);
    return { ok: true };
  },
  async testSource(id) {
    const rows = catalog(id);
    return {
      ok: true,
      count: rows.length,
      balance: find(state().sources, id).cached_balance,
      preview: structuredClone(rows.slice(0, 10)),
    };
  },
  async checkBalance(id) {
    const p = find(state().sources, id);
    return {
      ok: true,
      balance: p.cached_balance,
      currency: 'CNY',
      status: 'success',
      low_balance: (p.cached_balance ?? 0) < p.low_balance_threshold,
    };
  },
  async syncSource(id) {
    const s = state(),
      p = find(s.sources, id),
      rows = catalog(id);
    p.last_sync_at = now();
    p.last_sync_status = 'success';
    const summary = {
      ok: true,
      fetched_count: rows.length,
      synced_count: rows.length,
      out_of_stock_count: rows.filter((i) => !i.raw_stock).length,
      skipped_count: 0,
      alerts: [] as string[],
      duration_ms: 0,
      message: note(3),
    };
    s.logs.unshift({
      ...summary,
      id: s.next++,
      source_id: id,
      source_name: p.name,
      trigger_type: 'manual',
      status: 'success',
      created_at: p.last_sync_at,
    });
    return summary;
  },
  async listItems(id) {
    return { items: structuredClone(catalog(id)) };
  },
  async updateItem(id, input) {
    const item = find(state().items, id);
    if (input.lock_local_price !== undefined) item.lock_local_price = Number(input.lock_local_price);
    if (input.action === 'collect') {
      const productId = key(item.upstream_item_id);
      if (
        !state().bindings.some(
          (b) =>
            b.product_id === productId &&
            b.source_id === item.source_id &&
            b.upstream_item_id === item.upstream_item_id
        )
      )
        await upstreamApi.saveBinding({
          product_id: productId,
          spec_id: 'default',
          source_id: item.source_id,
          upstream_item_id: item.upstream_item_id,
        });
      item.local_product_id = productId;
      item.local_title = item.raw_title;
      item.collect_status = 'collected';
    } else if (input.action) item.collect_status = input.action === 'ignore' ? 'ignored' : 'pending';
    return { ok: true as const, local_product_id: item.local_product_id ?? undefined, alerts: [] };
  },
  async listBindings(id) {
    const s = state();
    return {
      bindings: s.bindings
        .filter((b) => !id || b.product_id === id)
        .map((b) => {
          const p = find(s.sources, b.source_id);
          return { ...b, source_name: p.name, source_status: p.status, cached_balance: p.cached_balance };
        }),
    };
  },
  async saveBinding(input) {
    const s = state();
    const item =
      catalog(input.source_id).find((i) => i.upstream_item_id === input.upstream_item_id) ?? unsupported(1);
    const p = find(s.sources, input.source_id);
    if (
      s.bindings.some(
        (b) =>
          b.source_id === p.id &&
          b.product_id === input.product_id &&
          b.upstream_item_id === item.upstream_item_id
      )
    )
      unsupported(1);
    s.bindings.push({
      ...input,
      id: s.next++,
      product_title: products.find((l) => key(l.sku) === input.product_id)?.title,
      source_name: p.name,
      adapter_type: p.adapter_type,
      upstream_spec_id: input.upstream_spec_id ?? '',
      fulfillment_mode: input.fulfillment_mode ?? 'local_first',
      routing_strategy: input.routing_strategy ?? 'priority',
      priority: input.priority ?? 10,
      cached_cost: item.raw_price,
      cached_stock: item.raw_stock,
      is_enabled: Number(input.is_enabled ?? true),
      circuit_broken_reason: '',
      updated_at: now(),
    });
    return { ok: true as const };
  },
  async updateBinding(id, productId, input) {
    const row = find(state().bindings, id);
    if (row.product_id !== productId) unsupported(1);
    row.priority = input.priority ?? row.priority;
    row.fulfillment_mode = input.fulfillment_mode ?? row.fulfillment_mode;
    row.routing_strategy = input.routing_strategy ?? row.routing_strategy;
    if (input.is_enabled !== undefined) row.is_enabled = Number(input.is_enabled);
    row.updated_at = now();
    return { ok: true as const };
  },
  async deleteBinding(id, productId) {
    const s = state();
    s.bindings = s.bindings.filter((b) => b.id !== id || b.product_id !== productId);
    return { ok: true as const };
  },
  async pullCards(id, quantity) {
    const s = state(),
      row = find(s.bindings, id),
      p = find(s.sources, row.source_id);
    const item = catalog(p.id).find((i) => i.upstream_item_id === row.upstream_item_id) ?? unsupported(1);
    const cost = BigInt(Math.round(row.cached_cost * 100));
    if (
      !row.is_enabled ||
      p.status !== 'active' ||
      quantity !== 1 ||
      item.raw_stock < 1 ||
      cost + s.spent > BigInt(s.cents) ||
      (p.cached_balance ?? 0) < row.cached_cost
    )
      unsupported(4);
    p.cached_balance = (Math.round((p.cached_balance ?? 0) * 100) - Number(cost)) / 100;
    item.raw_stock -= 1;
    row.cached_stock = item.raw_stock;
    s.spent += cost;
    const upstreamOrderNo = crypto.randomUUID();
    s.orders.unshift({
      id: s.next++,
      local_order_no: '',
      attempt_no: 1,
      idempotency_out_trade_no: upstreamOrderNo,
      source_id: p.id,
      source_name: p.name,
      product_id: row.product_id,
      spec_id: row.spec_id,
      upstream_item_id: row.upstream_item_id,
      upstream_spec_id: row.upstream_spec_id,
      quantity,
      upstream_order_no: upstreamOrderNo,
      upstream_cost: row.cached_cost,
      status: 'succeeded',
      purpose: 'restock_pull',
      cards: [],
      error_message: '',
      created_at: now(),
      updated_at: now(),
    });
    return { ok: true, imported: 1, upstreamOrderNo, cost: row.cached_cost, cards: [] };
  },
  async setBudget(input) {
    const s = state();
    if (input.version !== s.version) unsupported(1);
    s.version++;
    s.cents = input.cents;
    return { ok: true as const };
  },
  async getLedger() {
    const s = state(),
      remaining = BigInt(s.cents) - s.spent;
    return {
      upstream_orders: structuredClone(s.orders),
      exception_orders: [],
      budget: {
        day: now().slice(0, 10),
        version: s.version,
        cents: s.cents,
        held: '0',
        spent: String(s.spent),
        remaining: String(remaining < 0n ? 0n : remaining),
      },
    };
  },
};
Object.assign(upstreamApi, demo);
