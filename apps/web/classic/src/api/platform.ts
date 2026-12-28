import { z } from 'zod';
import { catalog, type Offer } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import type { BootstrapPayload, Product, UserProfile } from '../types';
import type { HelpArticle } from '../types/storefront';
import { ApiRequestError, getAuthToken } from './http';

type Role = 'admin' | 'member' | 'agent';
export interface Preview {
  Banner: React.ComponentType<{ lang: string; session: string; exit: () => void }>;
  offers: Offer[];
  brand: string;
  announcement: string;
  capabilities: BootstrapPayload['tenant']['capabilities'];
  enter(role: Role): Promise<string>;
}
let preview: Preview | undefined;
export function previewBanner() {
  return preview?.Banner;
}
export function supplyPreview(value: Preview) {
  preview = value;
}
const requested = new URLSearchParams(location.search).get('shop') ?? 'main';
async function shop() {
  const { slug } = await api(z.object({ slug: z.string().nullable() }), '', '/site');
  return z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
    .parse(slug ?? requested);
}
const person = z.object({
  buyer: z.uuid(),
  slug: z.string(),
  email: z.string(),
  role: z.enum(['admin', 'agent', 'member']),
});
export function yuan(cents: string) {
  const n = Number(cents);
  if (!Number.isSafeInteger(n) || Math.round((n / 100) * 100) !== n) throw new Error('INVALID');
  return n / 100;
}
// 仅在同一标签页给原版组件分配数字键。服务端始终使用真实身份和商品 UUID。
const indices = new Map<string, number>();
function key(value: string) {
  const id = indices.get(value) ?? indices.size + 1;
  indices.set(value, id);
  return id;
}
export async function identify(token: string, signal?: AbortSignal): Promise<UserProfile> {
  const me = await api(person, token, '/auth/me', { signal });
  const wallet = await api(z.object({ balance: z.string() }), token, '/store', { signal });
  return {
    id: key(me.buyer),
    buyer: me.buyer,
    email: me.email,
    display_name: me.email.split('@')[0],
    role: me.role === 'member' ? 'user' : me.role,
    balance: yuan(wallet.balance),
  };
}
export async function enter(
  input:
    | { role: Role }
    | { action: 'register' | 'login'; email: string; password: string; code?: string; invite?: string }
) {
  let token: string;
  if ('role' in input) {
    if (!preview) throw new Error('FORBIDDEN');
    token = await preview.enter(input.role);
  } else {
    if (preview) throw new Error('FORBIDDEN');
    const { action, ...fields } = input;
    const res = await api(
      z.union([z.object({ token: z.string() }), z.object({ factorRequired: z.literal(true) })]),
      '',
      `/auth/${action}`,
      { method: 'POST', body: JSON.stringify({ ...fields, slug: await shop() }) }
    );
    if (!('token' in res)) throw new ApiRequestError('TOTP', 401, 'TOTP_REQUIRED');
    token = res.token;
  }
  try {
    return { token, user: await identify(token) };
  } catch (error) {
    await leave(token).catch(() => undefined);
    throw error;
  }
}
export function leave(token: string) {
  return api(z.object({ ok: z.literal(true) }), token, '/auth/logout', { method: 'POST' });
}
export function directory(offers: Offer[], brand: string, notice: string) {
  const groups: BootstrapPayload['groups'] = [];
  const items: Product[] = offers.map((offer, sort_order) => {
    const [family, ...parts] = (offer.category || brand).split('/');
    const name = parts.join('/') || family;
    let group = groups.find((g) => g.name === family);
    if (!group) {
      const id = groups.length + 1;
      group = {
        id,
        slug: String(id),
        name: family,
        name_en: family,
        sort_order: id,
        is_collapsible: 1,
        categories: [],
      };
      groups.push(group);
    }
    let category = group.categories.find((c) => c.name === name);
    if (!category) {
      const id = key(JSON.stringify(['category', family, name]));
      category = {
        id,
        group_id: group.id,
        slug: `category-${id}`,
        name,
        name_en: offer.translations?.en?.category.split('/').at(-1) ?? name,
        icon: icon(name),
        badge_text: '',
        schema_type: '',
        sort_order: group.categories.length,
        product_count: 0,
      };
      group.categories.push(category);
    }
    category.product_count++;
    const price = yuan(offer.price);
    return {
      id: key(offer.sku),
      slug: offer.sku,
      max_quantity: 1,
      require_login: true,
      title: offer.title,
      title_en: offer.translations?.en?.title ?? offer.title,
      subtitle: offer.variant ?? '',
      subtitle_en: '',
      category_id: category.id,
      category,
      icon_key: icon(offer.title),
      accent_color: '',
      delivery_type: offer.instant ? 'auto' : 'manual',
      tags: offer.tags ?? [],
      base_price: price,
      price,
      original_price: offer.retail ? yuan(offer.retail) : null,
      wholesale_price: price,
      stock_mode: 'finite',
      available_stock: offer.available,
      stock_label: String(offer.available),
      seat_total: 0,
      seat_used: 0,
      summary_markdown: offer.description ?? '',
      detail_markdown: offer.description ?? '',
      risk_notice: '',
      faq: [],
      custom_fields: [],
      specs: [],
      is_featured: !!offer.featured,
      is_active: true,
      sort_order,
      sales_count: 0,
      warranty_days: offer.warrantyDays,
      translations_json: JSON.stringify(offer.translations ?? {}),
    };
  });
  const bootstrap: BootstrapPayload = {
    tenant: {
      isSubAgent: false,
      agentId: null,
      slug: null,
      brandName: brand,
      capabilities: preview?.capabilities,
      brandTagline: null,
      markupPercent: 0,
      commissionRate: 0,
    },
    settings: { brand_name: brand, popup_enabled: 'false' },
    groups,
    counts: { all: items.length, featured: items.filter((x) => x.is_featured).length },
    announcements: notice
      ? [
          {
            id: key(`notice:${notice}`),
            title: notice,
            title_en: '',
            content: notice,
            content_en: '',
            level: 'info',
            is_pinned: 1,
            created_at: '',
          },
        ]
      : [],
    payment_methods: [{ id: 'balance', name: 'CNY', enabled: 1, description: '' }],
  };
  return { items, bootstrap, offers };
}
export async function loadDirectory() {
  const session = getAuthToken();
  if (session) {
    const store = await api(catalog, session, '/store');
    return directory(store.offers, 'AcctHub', '');
  }
  if (preview) return directory(preview.offers, preview.brand, preview.announcement);
  const data = await api(
    z.object({
      offers: catalog.shape.offers,
      brand: z.string(),
      announcement: z.string(),
      paused: z.boolean(),
    }),
    '',
    `/shops/${await shop()}`
  );
  return directory(data.paused ? [] : data.offers, data.brand, data.announcement);
}
export function icon(title: string) {
  if (/api/i.test(title)) return 'cpu';
  return (
    [
      'claude',
      'openai',
      'gemini',
      'cursor',
      'midjourney',
      'netflix',
      'spotify',
      'youtube',
      'gmail',
      'notion',
      'cpu',
    ].find((k) => title.toLowerCase().includes(k)) ??
    (/gpt/i.test(title)
      ? 'openai'
      : /api/i.test(title)
        ? 'cpu'
        : /google/i.test(title)
          ? 'gemini'
          : /studio/i.test(title)
            ? 'midjourney'
            : 'puzzle')
  );
}

export async function articles(): Promise<{ articles: HelpArticle[] }> {
  if (preview) return { articles: [] };
  const rows = await api(
    z.array(
      z.object({
        id: z.uuid(),
        published: z.boolean(),
        kind: z.enum(['help', 'notice']),
        body: z.string(),
        title: z.string(),
      })
    ),
    '',
    `/shops/${await shop()}/articles`
  );
  return {
    articles: rows
      .filter((x) => x.published && x.kind === 'help')
      .map((row, sort_order) => ({
        id: key(row.id),
        category: '',
        title: row.title,
        content: row.body,
        title_en: '',
        content_en: '',
        sort_order,
      })),
  };
}
