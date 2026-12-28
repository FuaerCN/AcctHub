import { z } from 'zod';
import { api } from '../../../shop';
import type { TenantDomainItem } from '../types';
import { branches, branchSession, cents, context, me, ok, post } from './branch';
import { session } from './orders.api';
import { key } from './platform';
export async function availability(slug: string) {
  const normalized = slug.trim().toLowerCase();
  const { available } = await api(
    z.object({ available: z.boolean() }),
    session(),
    `/branches/availability?slug=${encodeURIComponent(normalized)}`
  );
  return { available, normalized, reason: available ? '' : 'CONFLICT', suggestions: [] as string[] };
}
export async function entry() {
  const {
    items: [item],
    origin,
  } = await branches();
  if (!item) throw new Error('NOT_FOUND');
  const { buyer } = await api(z.object({ buyer: z.uuid() }), session(), '/auth/me');
  return {
    agent_id: key(buyer),
    slug: item.slug,
    brand_name: item.brand,
    target_origin: item.domains[0] ? `https://${item.domains[0]}` : origin,
  };
}
export async function domains() {
  const {
    items: [item],
  } = await branches();
  const { buyer } = await api(z.object({ buyer: z.uuid() }), session(), '/auth/me');
  const items: TenantDomainItem[] = (item?.domains ?? []).map((hostname, i) => ({
    id: key(`host:${hostname}`),
    agent_id: key(buyer),
    hostname,
    domain_type: 'custom',
    is_primary: i === 0,
    auth_mode: 'manual_approval',
    status: 'active',
    verification_token: '',
    cf_hostname_id: '',
    ssl_status: '',
    authorized_at: null,
    expires_at: null,
    error_message: '',
    created_at: '',
    updated_at: '',
  }));
  return {
    items,
    quota: {
      allow_custom_domain: false,
      max_custom_domains: items.length,
      used_custom_domains: items.length,
    },
    domain_config: { neutral_base_domain: '', saas_cname_target: '', cf_saas_enabled: false },
  };
}
export async function brand(input: {
  brand_name?: string;
  seo_title?: string;
  seo_description?: string;
  announcement_banner?: string;
}) {
  const { brand_name, seo_title, seo_description, announcement_banner, ...settings } = input;
  const view = context();
  const command = {
    type: 'brand',
    version: view.site.version,
    brand: brand_name ?? view.site.brand,
    announcement: announcement_banner ?? view.site.announcement,
    seoTitle: seo_title,
    seoDescription: seo_description,
  };
  await api(
    ok,
    branchSession(),
    '/branches/desk/customize',
    post({ revision: view.revision, kind: 'brand', command, settings })
  );
  const { agent } = await me();
  if (!agent) throw new Error('STALE');
  return { ok: true, agent };
}
export async function saveTier(
  input: { name?: string; min_recharge?: number; discount_rate?: number },
  id?: number,
  remove = false
) {
  const view = context();
  const level = id ?? [1, 2, 3].find((l) => !view.levels.some((t) => t.level === l && t.enabled));
  if (!level) throw new Error('INVALID');
  const prev = view.levels.find((t) => t.level === level);
  if (id && !prev?.enabled) throw new Error('STALE');
  const command = {
    level,
    version: prev?.version ?? 0,
    enabled: !remove,
    cents: input.min_recharge == null ? prev?.cents : cents(input.min_recharge),
    bps: prev?.bps ?? 0,
    discountBps:
      input.discount_rate == null ? prev?.discountBps : Math.round((1 - input.discount_rate) * 10000),
  };
  await api(
    ok,
    branchSession(),
    '/branches/desk/customize',
    post({
      revision: view.revision,
      kind: 'tier',
      command,
      settings: input.name ? { [`tier_${level}`]: input.name } : {},
    })
  );
  if (view === context()) {
    view.revision++;
    view.levels = [
      ...view.levels.filter((t) => t.level !== level),
      {
        ...command,
        version: command.version + 1,
        cents: command.cents ?? '0',
        discountBps: command.discountBps ?? 0,
      },
    ];
  }
  return { ok: true, id: level };
}
