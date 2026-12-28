import { z } from 'zod';
import { api } from '../../../shop';
import { content } from './articles';
import { branchId, branchSession, cents, currentBranch, ok, post } from './branch';
import { session } from './orders.api';
import { key, yuan } from './platform';
import type { AgentCouponItem, AgentHelpItem } from './tenant-agent.api';

const pageSchema = { total: z.number(), page: z.number(), limit: z.number() };
export function deliverOrder(id: string) {
  return api(
    z.object({ ok: z.boolean(), status: z.string() }),
    session(),
    `/branches/orders/${z.uuid().parse(id)}/deliver`,
    post({})
  );
}
const order = z.object({
  consigned: z.boolean(),
  id: z.uuid(),
  title: z.string(),
  price: z.string(),
  created_at: z.string(),
  email: z.string(),
  channel: z.string(),
  payment: z.string(),
  status: z.string(),
  commission: z.string(),
});
const member = z.object({
  id: z.uuid(),
  email: z.string(),
  display_name: z.string().nullable(),
  created_at: z.string().nullable(),
  suspended: z.boolean(),
  orders: z.number(),
  spent: z.string(),
});
export async function actualOrders(query: URLSearchParams) {
  const page = await api(
    z.object({ ...pageSchema, items: z.array(order) }),
    branchSession(),
    `/branches/desk/orders?${query}`
  );
  return {
    ...page,
    items: page.items.map((row) => ({
      id: key(row.id),
      order_no: row.id,
      public_order_no: null,
      product_title: row.title,
      spec_name: '',
      quantity: 1,
      total_amount: yuan(row.price),
      payment_fee_amount: 0,
      commission_amount: yuan(row.commission),
      contact_email: row.email,
      payment_method: row.payment,
      settlement_mode: row.channel,
      status: row.status,
      is_private_product: !row.consigned,
      created_at: row.created_at,
    })),
  };
}
export async function actualMembers(query: URLSearchParams) {
  const page = await api(
    z.object({ ...pageSchema, items: z.array(member) }),
    branchSession(),
    `/branches/desk/members?${query}`
  );
  return {
    ...page,
    items: page.items.map((row) => ({
      id: key(row.id),
      email: row.email,
      display_name: row.display_name ?? '',
      status: row.suspended ? 'suspended' : 'active',
      order_count: row.orders,
      total_spent: yuan(row.spent),
      created_at: row.created_at ?? '',
    })),
  };
}
const prefs = z.object({
  revision: z.number(),
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export function preferences(token = branchSession()) {
  return api(prefs, token, '/branches/desk/preferences');
}

export async function save(values: Record<string, unknown>) {
  const token = branchSession();
  const { revision } = await preferences();
  const settings = prefs.shape.settings.parse(values);
  return api(prefs, token, '/branches/desk/preferences', post({ revision, settings }));
}
export async function siteSettings(input?: Record<string, unknown>) {
  const { settings } = await (input ? save(input) : preferences());
  return {
    ok: true,
    show_api_docs: settings.show_api_docs !== false,
    inherit_platform_help: settings.inherit_platform_help !== false,
    header_links_json: String(settings.header_links_json ?? '[]'),
  };
}
export async function notices() {
  const token = session(),
    branch = currentBranch();
  const data = await api(
    z.object({
      popup: z
        .object({
          title: z.string().nullable(),
          content: z.string().nullable(),
          frequency: z.string().nullable(),
          version: z.string().nullable(),
          source_name: z.string(),
        })
        .nullish(),
      notices: z.array(
        z.object({
          id: z.uuid(),
          title: z.string(),
          body: z.string(),
          presentation: z.object({ pinned: z.boolean().optional(), level: z.string().optional() }),
          changed_at: z.string(),
        })
      ),
    }),
    token,
    '/branches/summary'
  );
  if (token !== session() || branch !== currentBranch()) throw new Error('STALE');
  const settings: Record<string, string> = {};
  if (branch)
    for (const [k, v] of Object.entries((await preferences()).settings))
      if (typeof v === 'string') settings[k] = v;
  if (branch !== currentBranch()) throw new Error('STALE');
  return {
    settings,
    announcements: branch ? (await content(true, undefined, branchSession)).announcements : [],
    upstream_notices: data.notices.map((n) => ({
      id: key(n.id),
      title: n.title,
      title_en: '',
      content: n.body,
      content_en: '',
      audience: 'direct_downlines',
      is_pinned: Number(n.presentation.pinned ?? false),
      level: n.presentation.level ?? 'info',
      created_at: n.changed_at,
    })),
    upstream_popup: {
      enabled: !!data.popup,
      title: data.popup?.title ?? '',
      content: data.popup?.content ?? '',
      frequency: data.popup?.frequency ?? 'once_per_day',
      version: data.popup?.version ?? '',
      source_name: data.popup?.source_name ?? '',
    },
  };
}
export async function help(): Promise<{ items: AgentHelpItem[] }> {
  const { help_articles } = await content(true, undefined, branchSession);
  return {
    items: help_articles.map((a) => ({
      ...a,
      owner_agent_id: key(currentBranch()?.slug ?? ''),
      is_active: 1,
    })),
  };
}
const coupons = z.array(
  z.object({
    id: z.uuid(),
    code: z.string(),
    label: z.string().nullable(),
    cents: z.string().nullable(),
    bps: z.number().nullable(),
    minimum: z.string(),
    active: z.boolean(),
    revision: z.number(),
    quota: z.number(),
    used: z.number(),
    created: z.string().nullable(),
    expires: z.string().nullable(),
  })
);
const campaignId = (uuid: string, revision: number) => key(`coupon:${uuid}:${revision}`);
export async function campaigns(): Promise<{ items: AgentCouponItem[] }> {
  const token = branchSession();
  const rows = await api(coupons, token, '/manage/coupons');
  if (token !== branchSession()) throw new Error('STALE');
  return {
    items: rows.map((r) => ({
      id: campaignId(r.id, r.revision),
      owner_agent_id: key(currentBranch()?.slug ?? ''),
      code: r.code,
      name: r.label ?? r.code,
      discount_type: r.bps ? 'percent' : 'fixed',
      discount_value: r.bps ? r.bps / 100 : yuan(r.cents ?? '0'),
      min_order_amount: yuan(r.minimum),
      max_uses: r.quota,
      used_count: r.used,
      expires_at: r.expires,
      is_active: Number(r.active),
      created_at: r.created ?? '',
    })),
  };
}
export async function campaign(
  input: Pick<
    AgentCouponItem,
    'code' | 'name' | 'discount_type' | 'discount_value' | 'min_order_amount' | 'max_uses'
  > & { expires_at?: string }
) {
  const { id } = await api(
    z.object({ id: z.uuid() }),
    branchSession(),
    '/manage/coupons',
    post({
      label: input.name || input.code,
      code: input.code,
      percent: input.discount_type === 'percent',
      value: cents(input.discount_value),
      minimum: cents(input.min_order_amount),
      limit: input.max_uses,
      expires: input.expires_at ? new Date(input.expires_at).toISOString() : undefined,
    })
  );
  return { ok: true, id: key(id) };
}
export async function updateCampaign(id: number, active: boolean | null) {
  const token = branchSession();
  const row = (await api(coupons, token, '/manage/coupons')).find((r) => campaignId(r.id, r.revision) === id);
  if (!row || token !== branchSession()) throw new Error('STALE');
  return api(ok, token, `/manage/coupons/${row.id}`, post({ active, revision: row.revision }));
}

const historyItem = z.object({
  id: z.string(),
  version: z.string(),
  title: z.string(),
  content: z.string(),
  frequency: z.string(),
  enabled: z.boolean(),
  sent_at: z.string(),
});
export function popupHistory(existing: string, values: Record<string, string>, remove?: string) {
  const items = z.array(historyItem).parse(JSON.parse(existing || '[]'));
  if (remove) {
    const remaining = items.filter((item) => item.id !== remove);
    if (remaining.length === items.length) throw new Error('STALE');
    return remaining;
  }
  const version = values.downline_popup_version;
  if (!version || items.some((item) => item.version === version)) return items;
  items.unshift({
    id: crypto.randomUUID(),
    version,
    title: values.downline_popup_title ?? '',
    content: values.downline_popup_content ?? '',
    frequency: values.downline_popup_frequency || 'once_per_day',
    enabled: values.downline_popup_enabled === 'true',
    sent_at: new Date().toISOString(),
  });
  while (items.length > 1 && (items.length > 20 || JSON.stringify(items).length > 16000)) items.pop();
  return items;
}
export async function publishPopup(token: string, values: Record<string, string>, remove?: string) {
  const { revision, settings } = await preferences(token);
  const patch = Object.fromEntries(Object.entries(values).filter(([k]) => k.startsWith('downline_popup_')));
  const items = popupHistory(String(settings.downline_popup_history ?? ''), patch, remove);
  await api(
    prefs,
    token,
    '/branches/desk/preferences',
    post({ revision, settings: { ...patch, downline_popup_history: JSON.stringify(items) } })
  );
  return { ok: true, items };
}

export function consign(sku: string, source: string, price: string, units: number) {
  return api(
    ok,
    session(),
    '/branches/consignments',
    post({ branch: branchId(), sku, source, cents: cents(Number(price)), units })
  );
}
