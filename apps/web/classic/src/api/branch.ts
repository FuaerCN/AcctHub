import { z } from 'zod';
import { api } from '../../../shop';
import type {
  AgentMeDto,
  AgentTierDto,
  AgentWithdrawalRecordDto,
} from '../../shared/contracts/agent.contract';
import { host } from '../host';
import { currentBranch, replaceBranch } from './branch-session';
import { getAuthScope, getAuthToken, subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { key, leave, yuan } from './platform';

export const ok = z.object({ ok: z.literal(true) });
export function post(body: unknown) {
  return { method: 'POST', body: JSON.stringify(body) };
}
export function cents(amount: number) {
  const value = Math.round(amount * 100);
  if (!Number.isSafeInteger(value) || value < 0 || value / 100 !== amount) throw new Error('INVALID');
  return String(value);
}
const branch = z.object({
  branch: z.uuid(),
  agent: z.uuid(),
  slug: z.string(),
  email: z.string(),
  created: z.string(),
  brand: z.string(),
  domains: z.array(z.string()),
});
export const branches = (signal?: AbortSignal) =>
  api(
    z.object({
      shopLimit: z.int().min(0).max(100),
      items: z.array(branch),
      origin: z.string().nullable(),
      depth: z.number(),
    }),
    session(),
    '/branches',
    { signal }
  );
type Branch = z.infer<typeof branch>;

export { currentBranch };

subscribeAuthChanges(() => {
  const previous = replaceBranch();
  if (previous) void leave(previous.token).catch(() => undefined);
});
function desk() {
  const value = currentBranch();
  if (!value) throw new Error('UNAUTHORIZED');
  return value;
}
export const branchSession = () => desk().token;
export const branchId = () => desk().branch;
export const branchSlug = () => desk().slug;
export async function closeBranch() {
  const current = replaceBranch();
  if (current) await leave(current.token);
}
export async function connectBranch(slug: string, password: string, code: string) {
  const scope = getAuthScope();
  const previous = currentBranch();
  const { items, origin } = await branches();
  const owned = items.find((item) => item.slug === slug);
  if (scope !== getAuthScope() || previous !== currentBranch()) throw new Error('STALE');
  if (!owned || origin !== '') throw new Error('FORBIDDEN');
  const data = await api(
    z.union([
      z.object({ token: z.string(), role: z.string(), slug: z.string() }),
      z.object({ factorRequired: z.literal(true) }),
    ]),
    '',
    '/auth/login',
    post({ email: owned.email, slug, password, code: code || undefined })
  );
  if ('factorRequired' in data) throw new Error('TOTP');
  if (
    data.role !== 'admin' ||
    data.slug !== slug ||
    scope !== getAuthScope() ||
    previous !== currentBranch()
  ) {
    await leave(data.token);
    throw new Error('FORBIDDEN');
  }
  replaceBranch({ scope, slug, branch: owned.branch, token: data.token });
  if (previous) void leave(previous.token).catch(() => undefined);
}
export async function createBranch(slug: string, password: string) {
  const result = await api(
    z.object({ slug: z.string() }),
    session(),
    '/branches',
    post({ slug, password, confirmed: true })
  );
  return result.slug;
}
const tier = z.object({
  level: z.number(),
  version: z.number(),
  cents: z.string(),
  bps: z.number(),
  discountBps: z.number(),
  enabled: z.boolean(),
});
const tierData = z.object({
  level: z.number(),
  discount: z.number(),
  levels: z.array(tier),
  history: z.array(z.object({ id: z.uuid(), level: z.number(), cents: z.string(), at: z.string() })),
});
function displayTier(t: z.infer<typeof tier>, prior: bigint): AgentTierDto {
  return {
    id: t.level,
    code: `${t.level}.${t.version}.${t.cents}`,
    name: `Lv. ${t.level}`,
    level_rank: t.level,
    min_recharge: yuan((prior + BigInt(t.cents)).toString()),
    discount_rate: 1 - t.discountBps / 10000,
    commission_rate: t.bps / 10000,
    sub_override_rate: 0,
    max_sub_agents: 0,
    badge_color: 'var(--accent)',
    perks: [],
  };
}
async function levels() {
  const data = await api(tierData, session(), '/tiers');
  const paid = data.history.reduce((sum, t) => sum + BigInt(t.cents), 0n);
  const tiers = data.levels
    .filter((t) => t.enabled && t.level <= data.level + 1)
    .map((t) => displayTier(t, t.level > data.level ? paid : 0n));
  return { data, tiers, paid };
}
export async function getTiers() {
  const tiers = getAuthToken() ? (await levels()).tiers : [];
  return { owner_agent_id: 0, site_brand: null, tiers };
}
const finance = z.object({
  wallet: z.string(),
  debt: z.string(),
  withdrawable: z.string(),
  withdrawals: z.array(
    z.object({
      id: z.uuid(),
      buyer: z.uuid(),
      requestId: z.uuid(),
      cents: z.string(),
      state: z.string(),
      channel: z.string().nullable(),
      reference: z.string().nullable(),
      createdAt: z.string(),
      paidAt: z.string().nullable(),
      reviewedAt: z.string().nullable(),
    })
  ),
});
async function funds() {
  const data = await api(finance, session(), '/finance');
  const withdrawals: AgentWithdrawalRecordDto[] = data.withdrawals.map((w) => ({
    id: key(w.id),
    agent_id: key(w.buyer),
    user_id: key(w.buyer),
    amount: yuan(w.cents),
    channel: w.channel ?? '',
    account_info: '',
    account_name: '',
    status: w.state,
    admin_note: w.reference ?? '',
    created_at: w.createdAt,
    processed_at: w.paidAt ?? w.reviewedAt,
  }));
  return {
    wallet: yuan(data.wallet),
    balance: yuan(data.withdrawable),
    receivable_amount: yuan(data.debt),
    withdrawals,
  };
}
export const withdrawals = () => funds();
export async function withdraw(amount: number, requestId: string) {
  return api(ok, session(), '/withdrawals', post({ requestId, cents: cents(amount) }));
}
export async function upgrade(payload: {
  target_tier_code?: string;
  target_tier_id?: number;
  payment_method?: string;
}) {
  const [level, version, expectedCents] = (payload.target_tier_code ?? '').split('.');
  if (
    Number(level) !== payload.target_tier_id ||
    !version ||
    !expectedCents ||
    payload.payment_method !== 'balance'
  )
    throw new Error('INVALID');
  return api(
    ok,
    session(),
    '/tiers/upgrade',
    post({
      level: Number(level),
      version: Number(version),
      expectedCents,
      requestId: crypto.randomUUID(),
      confirmed: true,
    })
  );
}
const detail = z.object({
  account: z.object({
    allow_own_payment: z.boolean(),
    allow_private_products: z.boolean(),
    slug: z.string(),
    brand: z.string(),
    since: z.string().nullable(),
  }),
  totals: z.object({ commission: z.string(), bonus: z.string(), revenue: z.string() }),
  ledger: z.array(
    z.object({ id: z.uuid(), depth: z.number(), kind: z.string(), cents: z.string(), at: z.string() })
  ),
  recent: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      price: z.string(),
      cents: z.string(),
      state: z.string(),
      channel: z.string(),
    })
  ),
  children: z.array(
    z.object({
      buyer: z.uuid(),
      email: z.string(),
      display_name: z.string().nullable(),
      registered_at: z.string().nullable(),
      suspended: z.boolean(),
      level: z.number(),
      commission: z.string(),
      revenue: z.string(),
      children: z.number(),
      upgraded: z.string(),
    })
  ),
  counts: z.object({ total: z.number(), direct: z.number() }),
});
type Tier = {
  level: number;
  version: number;
  cents: string;
  bps: number;
  discountBps: number;
  enabled: boolean;
};
type View = {
  revision: number;
  id: number;
  site: { version: number; announcement: string; brand: string };
  levels: Tier[];
};
let current: View | undefined;
function remember(view: View) {
  current = view;
}
export function context() {
  if (!current || current.id !== currentBranch()?.id) throw new Error('STALE');
  return current;
}

async function extras() {
  const id = currentBranch()?.id;
  if (!id) return { tiers: [], brand: {} };
  const token = branchSession();
  const site = await api(
    z.object({
      version: z.int(),
      brand: z.string(),
      announcement: z.string(),
      seoTitle: z.string(),
      seoDescription: z.string(),
    }),
    token,
    '/manage/site'
  );
  const { revision, settings } = await api(
    z.object({
      revision: z.int(),
      settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    }),
    token,
    '/branches/desk/preferences'
  );
  const { levels } = await api(tierData, token, '/tiers');
  if (id !== currentBranch()?.id) throw new Error('STALE');
  remember({ id, revision, site, levels });
  const read = (field: string) => String(settings[field] ?? '');
  return {
    tiers: levels
      .filter((t) => t.enabled)
      .map((t) => ({ ...displayTier(t, 0n), name: read(`tier_${t.level}`) || `Lv. ${t.level}` })),
    brand: {
      brand_name: site.brand,
      announcement_banner: site.announcement,
      seo_title: site.seoTitle,
      seo_description: site.seoDescription,
      brand_tagline: read('brand_tagline'),
      support_label: read('support_label'),
      support_url: read('support_url'),
      support_links_json: read('support_links_json'),
      support_media_json: read('support_media_json'),
      support_note: read('support_note'),
      markup_percent: Number(settings.markup_percent ?? 0),
      theme_accent: read('theme_accent'),
      favicon_url: read('favicon_url'),
      og_image_url: read('og_image_url'),
      footer_text: read('footer_text'),
    },
  };
}
export type Workbench = AgentMeDto & {
  shops: Branch[];
  shopLimit: number;
  deskId?: number;
  branch?: Branch;
  origin?: string | null;
  parentSlug?: string;
};
let connecting: { scope: string; task: Promise<void> } | undefined;
async function enterBranch(token: string, shops: Branch[]) {
  const scope = getAuthScope();
  if (currentBranch() || !host.branchSession) return;
  if (connecting?.scope === scope) return connecting.task;
  const task = host
    .branchSession(token)
    .then((result) => {
      const shop = shops.find((row) => row.slug === result.slug);
      if (!shop || scope !== getAuthScope() || currentBranch()) throw new Error('STALE');
      replaceBranch({ scope, branch: shop.branch, ...result });
    })
    .finally(() => {
      if (connecting?.scope === scope) connecting = undefined;
    });
  connecting = { scope, task };
  return task;
}
export async function me(): Promise<Workbench> {
  const token = session();
  const account = await api(
    z.object({ buyer: z.uuid(), role: z.string(), slug: z.string() }),
    token,
    '/auth/me'
  );
  const links = account.role === 'agent' ? await branches() : null;
  if (session() !== token) throw new Error('STALE');
  if (links) await enterBranch(token, links.items);
  const active = currentBranch();
  const { data, tiers, paid } = await levels();
  const wallet = await funds();
  const summary = account.role === 'agent' ? await api(detail, token, '/branches/summary') : null;
  const access = summary
    ? await api(z.object({ addresses: z.array(z.string()) }), token, '/agent/key/access')
    : null;
  const child = links?.items.find((item) => item.branch === active?.branch);
  if (active !== currentBranch() || (active && !child)) throw new Error('STALE');
  const extra = await extras();
  const current = tiers.find((t) => t.id === data.level);
  const id = key(account.buyer);
  if (session() !== token || active !== currentBranch()) throw new Error('STALE');
  return {
    shops: links?.items ?? [],
    shopLimit: links?.shopLimit ?? 0,
    deskId: active?.id,
    capabilities: summary
      ? {
          allow_own_payment: summary.account.allow_own_payment,
          allow_private_products: summary.account.allow_private_products,
        }
      : undefined,
    branch: child,
    origin: links?.origin,
    parentSlug: account.slug,
    agent: summary
      ? {
          id,
          user_id: id,
          tier_id: data.level,
          depth: links?.depth,
          slug: child?.slug ?? summary.account.slug,
          brand_name: child?.brand || child?.slug || summary.account.brand || summary.account.slug,
          brand_tagline: '',
          markup_percent: 0,
          commission_rate: current?.commission_rate ?? 0,
          api_key: '',
          api_ip_whitelist: access?.addresses.join('\n') ?? '',
          status: 'active',
          total_revenue: yuan(summary.totals.revenue),
          total_commission: yuan(
            (BigInt(summary.totals.commission) + BigInt(summary.totals.bonus)).toString()
          ),
          created_at: summary.account.since ?? '',
          ...extra.brand,
        }
      : null,
    tier: current ? { ...current, discount_rate: 1 - data.discount / 10000 } : null,
    next_tier: tiers.find((t) => t.id === data.level + 1) ?? null,
    all_tiers: tiers,
    my_downline_tiers: extra.tiers,
    total_recharged: yuan(paid.toString()),
    balance: wallet.wallet,
    receivable_amount: wallet.receivable_amount,
    sub_agents:
      summary?.children.map((a) => ({
        id: key(a.buyer),
        parent_agent_id: id,
        depth: 1,
        slug: '',
        brand_name: a.display_name ?? a.email,
        primary_domain: null,
        status: a.suspended ? 'suspended' : 'active',
        tier_id: a.level,
        owner_email: a.email,
        total_recharged: yuan(a.upgraded),
        tier_name: `Lv. ${a.level}`,
        discount_rate: null,
        total_revenue: yuan(a.revenue),
        total_commission: yuan(a.commission),
        sub_count: a.children,
        created_at: a.registered_at ?? '',
      })) ?? [],
    direct_sub_count: summary?.counts.direct ?? 0,
    total_downline_count: summary?.counts.total ?? 0,
    commission_ledger:
      summary?.ledger.map((l) => ({
        id: key(l.id),
        order_no: l.id,
        hop_distance: l.depth,
        reward_type: l.kind,
        amount: yuan(l.cents),
        note: '',
        source_slug: null,
        source_brand: null,
        created_at: l.at,
      })) ?? [],
    withdrawals: wallet.withdrawals,
    recharge_records: data.history.map((h) => ({
      id: key(h.id),
      amount: yuan(h.cents),
      payment_method: 'balance',
      unlocked_tier_name: `Lv. ${h.level}`,
      created_at: h.at,
    })),
    recent_orders:
      summary?.recent.map((o) => ({
        order_no: o.id,
        product_title: o.title,
        contact_email: '',
        quantity: 1,
        total_amount: yuan(o.price),
        commission_amount: o.state === 'claimed' ? yuan(o.cents) : 0,
        channel: o.channel,
        status: o.state === 'claimed' ? 'delivered' : o.state === 'reserved' ? 'paid' : o.state,
      })) ?? [],
    domain_config: { neutral_base_domain: '', saas_cname_target: '', cf_saas_enabled: false },
  };
}
