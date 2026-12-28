import { z } from 'zod';
import { api } from '../../../shop';
import type { AdminAgentTierRow } from '../features/admin/admin.types';
import { cents, ok, post } from './branch';
import { subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { yuan } from './platform';

type Level = {
  level: number;
  version: number;
  enabled: boolean;
  cents: string;
  bps: number;
  discountBps: number;
};
type Settings = Record<string, string | number | boolean>;
let view: { levels: Level[]; revision: number; settings: Settings } | undefined;
subscribeAuthChanges(() => {
  view = undefined;
});
export function rememberLevels(levels: Level[], revision: number, settings: Settings) {
  view = { levels, revision, settings };
}
export function displayLevel(t: Level, settings: Settings): AdminAgentTierRow {
  const extra = z
    .object({
      code: z.string(),
      level_rank: z.number(),
      max_sub_agents: z.number(),
      badge_color: z.string(),
      perks: z.array(z.string()),
      max_custom_domains: z.number(),
      allow_custom_domain: z.number(),
      allow_private_products: z.number(),
      allow_own_payment: z.number(),
    })
    .partial()
    .parse(JSON.parse(String(settings[`tier_meta_${t.level}`] ?? '{}')));
  return {
    id: t.level,
    code: String(t.level),
    name: String(settings[`tier_${t.level}`] ?? `Lv. ${t.level}`),
    level_rank: t.level,
    min_recharge: yuan(t.cents),
    discount_rate: (10000 - t.discountBps) / 10000,
    commission_rate: t.bps / 10000,
    sub_override_rate: 0,
    max_sub_agents: 0,
    badge_color: '',
    perks: [],
    ...extra,
  };
}
function discount(rate: number) {
  return z
    .int()
    .min(0)
    .max(10000)
    .parse(10000 - Math.round(rate * 10000));
}
export async function previewLoss(rate: number) {
  const { offers } = await api(
    z.object({ offers: z.array(z.object({ title: z.string(), price: z.string(), cost: z.string() })) }),
    session(),
    '/manage'
  );
  const bps = BigInt(discount(rate));
  const loss_items = offers.flatMap((row) => {
    const price = BigInt(row.price),
      cost = BigInt(row.cost);
    const sale = price - (price > cost ? ((price - cost) * bps) / 10000n : 0n);
    return sale < cost
      ? [
          {
            product_title: row.title,
            spec_name: '',
            sell_price: yuan(row.price),
            cost_price: yuan(row.cost),
            min_agent_price: yuan(String(sale)),
            loss_amount: yuan(String(cost - sale)),
          },
        ]
      : [];
  });
  return { loss_items, loss_confirmation: loss_items.length ? 'below-cost' : null, safe_min_discount: 0 };
}
export async function saveLevel(payload: Record<string, unknown>, id?: number, remove = false) {
  const snapshot = view;
  if (!snapshot) throw new Error('STALE');
  const level = id ?? [1, 2, 3].find((i) => !snapshot.levels.some((t) => t.level === i && t.enabled));
  if (!level) throw new Error('INVALID');
  const prev = snapshot.levels.find((t) => t.level === level);
  if (id && !prev?.enabled) throw new Error('STALE');
  const data = { ...(id && prev ? displayLevel(prev, snapshot.settings) : {}), ...payload };
  const code = String(data.code ?? level).trim(),
    name = String(data.name ?? '').trim();
  if (
    !name ||
    !code ||
    snapshot.levels.some(
      (t) => t.enabled && t.level !== level && displayLevel(t, snapshot.settings).code === code
    )
  )
    throw new Error('INVALID');
  const command = {
    level,
    version: prev?.version ?? 0,
    enabled: !remove,
    cents: cents(Number(data.min_recharge)),
    bps: Math.round(Number(data.commission_rate ?? 0) * 10000),
    discountBps: discount(Number(data.discount_rate)),
  };
  const meta = {
    code,
    level_rank: Number(data.level_rank ?? level),
    max_sub_agents: Number(data.max_sub_agents ?? 0),
    badge_color: String(data.badge_color ?? ''),
    perks: data.perks ?? [],
    max_custom_domains: Number(data.max_custom_domains ?? 0),
    allow_custom_domain: Number(!!data.allow_custom_domain),
    allow_private_products: Number(!!data.allow_private_products),
    allow_own_payment: Number(!!data.allow_own_payment),
  };
  const settings = { [`tier_${level}`]: name, [`tier_meta_${level}`]: JSON.stringify(meta) };
  await api(
    ok,
    session(),
    '/branches/desk/customize',
    post({ revision: snapshot.revision, kind: 'tier', command, settings })
  );
  if (snapshot === view) {
    snapshot.revision++;
    Object.assign(snapshot.settings, settings);
    snapshot.levels = [
      ...snapshot.levels.filter((t) => t.level !== level),
      { ...command, version: command.version + 1 },
    ];
  }
  return { ok: true, id: level };
}
