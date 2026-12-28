import { z } from 'zod';
import { parseCny } from '../../../../../packages/money';
import { api } from '../../../shop';
import type { AdminProductRow } from '../features/admin/admin.types';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { categorySource } from './navigation';
import { session } from './orders.api';
import { key, skuFor } from './platform';

let navigation = 0;
const products = new Map<number, { row: AdminProductRow; version: number }>();
const cards = new Map<number, { sku: string; id: string }>();
subscribeAuthChanges(() => {
  products.clear();
  cards.clear();
  navigation = 0;
});
export function rememberProducts(rows: AdminProductRow[], versions: number[], revision: number) {
  products.clear();
  navigation = revision;
  for (const [i, row] of rows.entries()) products.set(row.id, { row, version: versions[i] });
}
function previous(id: number) {
  const entry = products.get(id);
  if (!entry) throw new Error('STALE');
  return entry;
}
const product = z.object({
  category_id: z.int(),
  title: z.string(),
  base_price: z.number(),
  cost_price: z.number().nullish(),
  stock_mode: z.enum(['cards', 'manual_stock']),
  manual_stock: z.int(),
  delivery_type: z.enum(['auto', 'manual']),
  is_active: z.union([z.literal(0), z.literal(1), z.boolean()]),
  is_featured: z.union([z.literal(0), z.literal(1), z.boolean()]),
  detail_markdown: z.string(),
  tags: z.array(z.string()),
  guestPolicy: z.enum(['inherit', 'allow', 'members']).optional(),
  warranty_days: z.int().optional(),
});
const post = (data: unknown) => ({ method: 'POST', body: JSON.stringify(data) });
const saved = z.object({ sku: z.uuid() });
const ok = z.object({ ok: z.literal(true) });
async function save(payload: Record<string, unknown>, id?: number) {
  const before = id === undefined ? undefined : previous(id);
  const p = product.parse({ ...before?.row, ...payload });
  const { sku } = await api(
    saved,
    session(),
    '/manage/products',
    post({
      sku: before?.row.slug,
      version: before?.version,
      navigation,
      title: p.title,
      price: parseCny(String(p.base_price)).toString(),
      cost: parseCny(String(p.cost_price ?? 0)).toString(),
      kind: p.stock_mode === 'cards' ? 'card' : 'license',
      available: p.manual_stock,
      instant: p.delivery_type === 'auto',
      published: !!p.is_active,
      featured: !!p.is_featured,
      category: p.category_id ? categorySource(p.category_id) : '',
      description: p.detail_markdown,
      tags: p.tags,
      guestPolicy: p.guestPolicy,
      warranty: p.warranty_days ?? 7,
    })
  );
  return { id: key(sku), ok: true };
}
const card = z.object({
  id: z.string().regex(/^[1-9]\d*$/),
  order_id: z.uuid().nullable(),
  created: z.string(),
  sold: z.string().nullable(),
  damaged: z.boolean(),
  expired: z.boolean(),
});
export const productApi = {
  createProduct: (payload: Record<string, unknown>) => save(payload),
  updateProduct: (id: number, payload: Record<string, unknown>) => save(payload, id),
  deleteProduct: (id: number) =>
    api(ok, session(), `/manage/products/${skuFor(id)}/archive`, post({ version: previous(id).version })),
  async listCards(productId: number) {
    const sku = skuFor(productId),
      revision = getAuthRevision();
    const rows = await api(z.array(card), session(), `/manage/products/${sku}/cards`);
    if (revision !== getAuthRevision()) throw new Error('STALE');
    return {
      cards: rows.map((c) => {
        const id = key(`card:${sku}:${c.id}`);
        cards.set(id, { sku, id: c.id });
        return {
          id,
          product_id: productId,
          spec_id: '',
          card_content: `•••• · ${c.id}`,
          status: c.order_id ? 'sold' : c.damaged || c.expired ? 'disabled' : 'available',
          is_loop: 0,
          order_no: c.order_id,
          created_at: c.created,
          sold_at: c.sold,
        };
      }),
    };
  },
  deleteCard(id: number) {
    const c = cards.get(id);
    if (!c) throw new Error('STALE');
    return api(ok, session(), `/manage/products/${c.sku}/cards/${c.id}`, { method: 'DELETE' });
  },
  async importCards(
    productId: number,
    specId: string,
    lines: string,
    options?: { is_loop?: boolean; dedupe?: boolean }
  ) {
    if (options?.is_loop || (specId && specId !== 'default')) throw new Error('INVALID');
    const raw = lines
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const codes = options?.dedupe ? [...new Set(raw)] : raw;
    await api(saved, session(), `/offers/${skuFor(productId)}/cards`, post({ codes }));
    return { imported: codes.length, duplicates: raw.length - codes.length, rejected_samples: 0 };
  },
};
