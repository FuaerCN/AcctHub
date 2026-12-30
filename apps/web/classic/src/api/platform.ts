import { z } from 'zod';
import { type Navigation, navigation } from '../../../../../packages/contracts/navigation';
import { catalog, type Offer } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { host } from '../host';
import type { BootstrapPayload, Product, UserProfile } from '../types';
import { directMethods, methods } from './direct-payment';
import { ApiRequestError, getAuthScope, getAuthToken } from './http';

const requested = new URLSearchParams(location.search).get('shop') ?? 'main';
export async function shop() {
  const token = getAuthToken();
  if (host.branchSession && token) return (await api(person, token, '/auth/me')).slug;
  const { slug } = await api(z.object({ slug: z.string().nullable() }), '', '/site');
  return z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
    .parse(slug ?? requested);
}
const person = z.object({
  buyer: z.uuid(),
  displayName: z.string().optional(),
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
export function skuFor(id: number | undefined) {
  for (const [value, index] of indices) if (index === id) return z.uuid().parse(value);
  throw new Error('INVALID');
}
export function key(value: string) {
  const id = indices.get(value) ?? indices.size + 1;
  indices.set(value, id);
  return id;
}
export async function identify(token: string, signal?: AbortSignal): Promise<UserProfile> {
  const me = await api(person, token, '/auth/me', { signal });
  const wallet = await api(catalog, token, '/store', { signal });
  return {
    id: key(me.buyer),
    buyer: me.buyer,
    email: me.email,
    display_name: me.displayName ?? me.email.split('@')[0],
    role: me.role === 'member' ? 'user' : me.role,
    balance: yuan(wallet.balance),
    promo_balance: yuan(wallet.promoBalance),
    hold:
      wallet.checkout && (Number(wallet.checkout.walletHeld) || wallet.checkout.promoCents)
        ? {
            id: wallet.checkout.requestId,
            title: wallet.checkout.title,
            wallet: yuan(wallet.checkout.walletHeld ?? '0'),
            promo: yuan(wallet.checkout.promoCents ?? '0'),
          }
        : undefined,
  };
}
export async function enter(input: {
  action: 'register' | 'login';
  email: string;
  password: string;
  code?: string;
  invite?: string;
  displayName?: string;
}) {
  const { action, ...fields } = input;
  const res = await api(
    z.union([z.object({ token: z.string() }), z.object({ factorRequired: z.literal(true) })]),
    '',
    `/auth/${action}`,
    { method: 'POST', body: JSON.stringify({ ...fields, slug: await shop() }) }
  );
  if (!('token' in res)) throw new ApiRequestError('TOTP', 401, 'TOTP_REQUIRED');
  return acceptSession(res.token);
}
export async function acceptSession(token: string) {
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
export function directory(
  offers: (Offer & { selection?: boolean })[],
  brand: string,
  notice: string,
  sections: Navigation = [],
  presentation: Record<string, string> = {}
) {
  const ordered = (a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order;
  const groups: BootstrapPayload['groups'] = sections
    .map((g) => ({
      ...g,
      is_collapsible: 1,
      categories: g.categories.map((c) => ({ ...c, group_id: g.id, product_count: 0 })).sort(ordered),
    }))
    .sort(ordered);
  const sources = new Map(sections.flatMap((g) => g.categories.map((c) => [c.id, c.source] as const)));
  const sourceGroup = new Map(sections.flatMap((g) => g.categories.map((c) => [c.source, g.id] as const)));
  let groupId = groups.reduce((n, g) => Math.max(g.id, n), 0),
    categoryId = Math.max(0, ...sources.keys());

  const items: Product[] = offers.map((offer, sort_order) => {
    const [family, ...parts] = (offer.category || brand).split('/');
    const name = parts.join('/') || family;
    const source = offer.category ?? '';
    const existing = sourceGroup.get(source);
    let group = groups.find((g) => (existing !== undefined ? g.id === existing : g.name === family));
    if (!group) {
      const id = ++groupId;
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
    let category = group.categories.find((c) => sources.get(c.id) === source);
    if (!category) {
      const id = ++categoryId;
      sources.set(id, source);
      sourceGroup.set(source, group.id);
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
      collector: offer.collector,
      max_quantity: 1,
      hasForm: offer.hasForm,
      require_login: !!offer.selection,
      allow_card_selection: offer.selection,
      title: offer.title,
      title_en: offer.translations?.en?.title ?? offer.title,
      subtitle: offer.variant ?? '',
      subtitle_en: '',
      category_id: category.id,
      category,
      cover: offer.cover,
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
      brandName: presentation.brand_name || brand,
      brandTagline: presentation.brand_tagline || null,
      markupPercent: 0,
      commissionRate: 0,
    },
    settings: { brand_name: brand, announcement_banner: notice, popup_enabled: 'false', ...presentation },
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
    payment_methods: [
      { id: 'balance', name: 'CNY', enabled: 1, description: '' },
      ...(host.checkout?.methods ?? []),
    ],
  };
  const tree: Navigation = groups.map((g) => ({
    id: g.id,
    name: g.name,
    name_en: g.name_en,
    slug: g.slug,
    sort_order: g.sort_order,
    is_active: g.is_active === 0 ? 0 : 1,
    categories: g.categories.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      name_en: c.name_en,
      sort_order: c.sort_order,
      icon: c.icon,
      badge_text: c.badge_text,
      schema_type: c.schema_type,
      is_active: c.is_active === 0 ? 0 : 1,
      source: sources.get(c.id) ?? '',
    })),
  }));
  return { items, bootstrap, offers, tree };
}
// 同一会话内只合并在途的目录请求。完成、失败或身份切换后重新读取。
let pending:
  | { scope: string; session: string | null; request: ReturnType<typeof readGuestDirectory> }
  | undefined;
export async function loadDirectory() {
  const scope = getAuthScope();
  const session = getAuthToken();
  const assertCurrent = () => {
    if (scope !== getAuthScope() || session !== getAuthToken())
      throw new DOMException('会话已变更', 'AbortError');
  };

  if (pending?.scope === scope && pending.session === session) {
    const result = await pending.request;
    assertCurrent();
    return result;
  }
  const request = session ? readMemberDirectory(session, assertCurrent) : readGuestDirectory(assertCurrent);
  pending = { scope, session, request };
  try {
    const result = await request;
    assertCurrent();
    return result;
  } finally {
    if (pending?.request === request) pending = undefined;
  }
}
async function readMemberDirectory(session: string, assertCurrent: () => void) {
  const store = await api(catalog, session, '/store');
  assertCurrent();
  const { slug } = await api(person, session, '/auth/me');
  assertCurrent();
  const info = await api(
    z.object({
      brand: z.string(),
      announcement: z.string(),
      sections: navigation.nullish(),
      presentation: z.record(z.string(), z.string()).optional(),
    }),
    '',
    `/shops/${slug}`
  );
  const result = directory(
    [...store.offers, ...store.selections.map((row) => ({ ...row, selection: true }))],
    info.brand || 'AcctHub',
    info.announcement,
    info.sections ?? [],
    info.presentation
  );
  result.bootstrap.tenant.slug = slug;
  assertCurrent();
  if (!host.checkout)
    result.bootstrap.payment_methods.push(...(await directMethods(session).catch(() => [])));
  assertCurrent();
  return result;
}
async function readGuestDirectory(assertCurrent: () => void) {
  const slug = await shop();
  const [data, policy] = await Promise.all([
    api(
      z.object({
        offers: catalog.shape.offers,
        brand: z.string(),
        announcement: z.string(),
        paused: z.boolean(),
        sections: navigation.nullish(),
        presentation: z.record(z.string(), z.string()).optional(),
      }),
      '',
      `/shops/${slug}`
    ),
    api(
      z.object({
        enabled: z.boolean(),
        overrides: z.record(z.string(), z.boolean()),
        methods: z.array(z.string()),
      }),
      '',
      `/guest/policy?slug=${encodeURIComponent(slug)}`
    ),
  ]);
  assertCurrent();
  const result = directory(
    data.paused ? [] : data.offers,
    data.brand,
    data.announcement,
    data.sections ?? [],
    data.presentation
  );
  result.bootstrap.tenant.slug = slug;
  for (const item of result.items)
    item.require_login = !!item.require_login || !(policy.overrides[item.slug] ?? policy.enabled);
  if (!host.checkout)
    for (const id of policy.methods)
      if (Object.hasOwn(methods, id))
        result.bootstrap.payment_methods.push({
          id,
          name: methods[id as keyof typeof methods],
          enabled: 1,
          description: '',
        });
  assertCurrent();
  return result;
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
