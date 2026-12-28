import { z } from 'zod';
import { layout } from '../../../../../packages/contracts/navigation';
import { api } from '../../../shop';
import type { AgentPricingProductRow } from './agent.api';
import { branchSession, cents, currentBranch, ok, post } from './branch';
import { preferences } from './branch-content';
import { getGuestPolicy, productPolicy } from './guest-policy';
import { key, yuan } from './platform';
import type { AgentPrivateProductItem } from './tenant-agent.api';

const inventory = z.object({
  sku: z.uuid(),
  title: z.string(),
  price: z.string(),
  cost: z.string(),
  available: z.number(),
  kind: z.enum(['card', 'license']),
  version: z.number(),
  instant: z.boolean(),
  warrantyDays: z.number(),
});
const style = z.object({
  sku: z.uuid(),
  version: z.number(),
  description: z.string(),
  category: z.string(),
  tags: z.array(z.string()),
  featured: z.boolean(),
  published: z.boolean(),
});
type Row = z.infer<typeof inventory> & z.infer<typeof style>;
let latest:
  | {
      scope: number | undefined;
      rows: Row[];
      revision: number;
      categories: { id: number; name: string; source: string }[];
    }
  | undefined;
const cardKeys = new Map<number, { sku: string; id: string }>();
function snapshot() {
  if (!latest || !currentBranch() || latest.scope !== currentBranch()?.id) throw new Error('STALE');
  return latest;
}
function find(id: number) {
  const row = snapshot().rows.find((o) => key(o.sku) === id);
  if (!row) throw new Error('STALE');
  return row;
}
export async function products() {
  const token = branchSession();
  const { offers } = await api(z.object({ offers: z.array(inventory) }), token, '/manage');
  const site = await api(z.object({ navigation: layout, offers: z.array(style) }), token, '/manage/site');
  const policy = await getGuestPolicy(token);
  const sales = await api(
    z.array(z.object({ sku: z.uuid(), sales: z.number() })),
    token,
    '/branches/desk/sales'
  );
  if (token !== branchSession()) throw new Error('STALE');
  const categories = site.navigation.sections.flatMap((g) =>
    g.categories.map(({ id, name, source }) => ({ id, name, source }))
  );
  const styles = new Map(site.offers.map((o) => [o.sku, o]));
  const sold = new Map(sales.map((o) => [o.sku, o.sales]));
  const rows = offers.map((o) => {
    const meta = styles.get(o.sku);
    if (!meta || meta.version !== o.version) throw new Error('STALE');
    if (!categories.some((c) => c.source === meta.category))
      categories.push({
        id: Math.max(0, ...categories.map((c) => c.id)) + 1,
        name: meta.category || '—',
        source: meta.category,
      });
    return { ...o, ...meta };
  });
  if (!categories.length) categories.push({ id: 1, name: '—', source: '' });
  latest = { scope: currentBranch()?.id, rows, categories, revision: site.navigation.revision };
  const items: AgentPrivateProductItem[] = rows.map((o) => ({
    id: key(o.sku),
    category_id: categories.find((c) => c.source === o.category)?.id ?? 1,
    slug: o.sku,
    title: o.title,
    subtitle: '',
    tags: o.tags,
    base_price: yuan(o.price),
    original_price: null,
    cost_price: yuan(o.cost),
    stock_mode: o.kind === 'card' ? 'cards' : 'manual',
    delivery_type: o.instant ? 'auto' : 'manual',
    manual_stock: o.available,
    detail_markdown: o.description,
    warranty_days: o.warrantyDays,
    guestPolicy: productPolicy(policy, o.sku),
    is_featured: Number(o.featured),
    is_active: Number(o.published),
    sales_count: sold.get(o.sku) ?? 0,
    available_cards: o.available,
    created_at: '',
  }));
  return { categories, items };
}
export async function write(payload: Record<string, unknown>, id?: number) {
  const { revision, categories } = snapshot();
  const row = id ? find(id) : undefined;
  const category = categories.find((c) => c.id === Number(payload.category_id))?.source ?? row?.category;
  const { sku } = await api(
    z.object({ sku: z.uuid() }),
    branchSession(),
    '/manage/products',
    post({
      sku: row?.sku,
      version: row?.version,
      navigation: revision,
      category,
      title: payload.title ?? row?.title,
      price: payload.base_price == null ? row?.price : cents(Number(payload.base_price)),
      cost: payload.cost_price == null ? (row?.cost ?? '0') : cents(Number(payload.cost_price)),
      kind: row?.kind ?? (payload.stock_mode === 'cards' ? 'card' : 'license'),
      available: Number(payload.manual_stock ?? row?.available ?? 0),
      instant: payload.delivery_type == null ? row?.instant : payload.delivery_type === 'auto',
      published: Boolean(payload.is_active ?? row?.published),
      featured: Boolean(payload.is_featured ?? row?.featured),
      description: payload.detail_markdown ?? row?.description ?? '',
      tags: payload.tags ?? row?.tags ?? [],
      guestPolicy: payload.guestPolicy,
      warranty: Number(payload.warranty_days ?? row?.warrantyDays ?? 0),
    })
  );
  return { ok: true, id: key(sku), slug: sku };
}
export function archive(id: number) {
  const { sku, version } = find(id);
  return api(ok, branchSession(), `/manage/products/${sku}/archive`, post({ version }));
}
export async function cards(product: number) {
  const { sku } = find(product),
    token = branchSession();
  const rows = await api(
    z.array(
      z.object({
        id: z.string(),
        order_id: z.uuid().nullable(),
        sold: z.string().nullable(),
        created: z.string(),
        damaged: z.boolean(),
        expired: z.boolean(),
      })
    ),
    token,
    `/manage/products/${sku}/cards`
  );
  if (token !== branchSession()) throw new Error('STALE');
  return {
    cards: rows.map((r) => {
      const id = key(`card:${sku}:${r.id}`);
      cardKeys.set(id, { sku, id: r.id });
      return {
        id,
        spec_id: 'default',
        card_content: `•••• #${r.id}`,
        status: r.order_id
          ? r.sold
            ? 'sold'
            : 'reserved'
          : r.expired
            ? 'expired'
            : r.damaged
              ? 'damaged'
              : 'available',
        is_loop: 0,
        order_no: r.order_id,
        created_at: r.created,
      };
    }),
  };
}
export async function importCards(
  product: number,
  lines: string,
  spec: string,
  options?: { is_loop?: boolean; dedupe?: boolean }
) {
  if (spec !== 'default' || options?.is_loop) throw new Error('INVALID');
  const { sku } = find(product);
  const source = lines
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const codes = options?.dedupe ? [...new Set(source)] : source;
  await api(z.object({ sku: z.literal(sku) }), branchSession(), `/offers/${sku}/cards`, post({ codes }));
  return { ok: true, imported: codes.length, duplicates: source.length - codes.length };
}
export function deleteCard(id: number) {
  const card = cardKeys.get(id);
  if (!card || !snapshot().rows.some((o) => o.sku === card.sku)) throw new Error('STALE');
  return api(ok, branchSession(), `/manage/products/${card.sku}/cards/${card.id}`, { method: 'DELETE' });
}

const before = z.object({
  price: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  published: z.boolean().optional(),
});
let rates:
  | {
      scope: number | undefined;
      revision: number;
      navigation: number;
      items: { row: Row; base: z.infer<typeof before>; name: string; id: number }[];
    }
  | undefined;
export async function pricing() {
  const token = branchSession();
  await products();
  const { revision, settings } = await preferences();
  if (token !== branchSession()) throw new Error('STALE');
  const { rows, scope, revision: navigation } = snapshot();
  const list = rows.map((row) => {
    const name = `sku_${row.sku.replaceAll('-', '_')}`;
    return {
      row,
      name,
      id: key(`pricing:${row.sku}:${row.version}`),
      base: before.parse(JSON.parse(String(settings[name] || '{}'))),
    };
  });
  rates = { scope, revision, navigation, items: list };
  const items: AgentPricingProductRow[] = list.map(({ id, row: r, base: b }) => {
    const price = yuan(r.price),
      original = yuan(b.price ?? r.price);
    return {
      product_id: id,
      title: r.title,
      original_title: b.title ?? r.title,
      subtitle: '',
      original_subtitle: '',
      is_listed: r.published,
      has_content_override: !!b.title,
      override: b.title
        ? {
            custom_title: r.title,
            custom_subtitle: '',
            custom_detail_markdown: r.description,
            custom_risk_notice: '',
          }
        : null,
      original_detail_markdown: b.description ?? r.description,
      original_risk_notice: '',
      specs: [
        {
          spec_id: 'default',
          spec_name: r.title,
          main_price: original,
          cost_price: yuan(r.cost),
          default_sell_price: original,
          custom_price: b.price ? price : null,
          effective_sell_price: price,
          estimated_profit: yuan(String(BigInt(r.price) - BigInt(r.cost))),
        },
      ],
    };
  });
  return {
    tier_name: currentBranch()?.slug ?? '',
    discount_rate: 1,
    default_markup_percent: Number(settings.markup_percent ?? 0),
    items,
  };
}
function view() {
  if (!rates || !currentBranch() || rates.scope !== currentBranch()?.id) throw new Error('STALE');
  return rates;
}
type Target = { product_id: number; spec_id: string };
export async function batch(
  input: { mode: string; scope?: 'all'; value?: number; rounding?: string; targets?: Target[] },
  custom?: number
) {
  const v = view(),
    settings: Record<string, string> = {};
  const targets =
    input.targets ??
    (input.scope === 'all' || input.mode === 'reset_all'
      ? v.items.map((x) => ({ product_id: x.id, spec_id: 'default' }))
      : []);
  const items = targets.map((t) => {
    const selected = v.items.find((r) => r.id === t.product_id);
    if (!selected || t.spec_id !== 'default') throw new Error('STALE');
    const { row, base, name } = selected;
    const original = base.price ?? row.price,
      reset = input.mode === 'reset_all';
    let price = BigInt(original);
    if (!reset) {
      const value = BigInt(cents(input.value ?? 0));
      const from = BigInt(input.mode === 'markup_main_pct' ? original : row.cost);
      price =
        custom !== undefined
          ? BigInt(cents(custom))
          : input.mode === 'markup_cost_fixed'
            ? from + value
            : (from * (10000n + value) + 5000n) / 10000n;
      if (input.rounding === 'integer') price = ((price + 99n) / 100n) * 100n;
      if (input.rounding === 'point9') price = ((price + 9n) / 100n) * 100n + 90n;
    }
    settings[name] = JSON.stringify({ ...base, price: reset ? undefined : original });
    return { sku: row.sku, version: row.version, price: String(price) };
  });
  await api(ok, branchSession(), '/branches/desk/prices', post({ items, settings, revision: v.revision }));
  return { ok: true, updated_count: items.length, cleared: input.mode === 'reset_all', custom_price: custom };
}
export async function override(
  id: number,
  input?: { is_listed?: boolean; custom_title?: string | null; custom_detail_markdown?: string | null }
) {
  const v = view(),
    entry = v.items.find((x) => x.id === id);
  if (!entry) throw new Error('STALE');
  const { row, base, name } = entry;
  const { warrantyDays, ...source } = row;
  const original = {
    price: base.price,
    title: base.title ?? row.title,
    description: base.description ?? row.description,
    published: base.published ?? row.published,
  };
  const product = {
    ...source,
    warranty: warrantyDays,
    navigation: v.navigation,
    title: input ? input.custom_title || row.title : original.title,
    description: input ? (input.custom_detail_markdown ?? row.description) : original.description,
    published: input ? (input.is_listed ?? row.published) : original.published,
  };
  const settings = { [name]: JSON.stringify(input ? original : { price: base.price }) };
  await api(ok, branchSession(), '/branches/desk/prices', post({ product, settings, revision: v.revision }));
  return { ok: true, is_listed: product.published };
}
