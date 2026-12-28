import { z } from 'zod';
import { api } from '../../../shop';
import { globalSaasPolicyDtoSchema, tenantDomainDtoSchema } from '../../shared/contracts/tenant.contract';
import type { TenantDomainItem } from '../types';
import { branchSlug, ok, post } from './branch';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { key, skuFor } from './platform';

const policy = globalSaasPolicyDtoSchema.extend({ revision: z.int() });
let revision: number | undefined;
subscribeAuthChanges(() => {
  revision = undefined;
});
export async function readPolicy() {
  const auth = getAuthRevision();
  const current = await api(policy, session(), '/branches/policy');
  if (auth !== getAuthRevision()) throw new Error('STALE');
  revision = current.revision;
  return current;
}
export async function savePolicy(patch: Record<string, unknown>) {
  const auth = getAuthRevision();
  const version = revision ?? (await readPolicy()).revision;
  if (auth !== getAuthRevision()) throw new Error('STALE');
  const data = Object.fromEntries(
    Object.entries(patch).filter(
      ([k, v]) =>
        !((k === 'cf_saas_api_token' || k === 'cf_saas_zone_id') && v === '') &&
        !(k === 'clear_cf_token' && !v) &&
        !(['agent_signup_platform_fee_pct', 'agent_withdrawal_fee_pct'].includes(k) && v === 0)
    )
  );
  const saved = await api(
    policy.extend({ ok: z.literal(true) }),
    session(),
    '/branches/policy',
    post({ ...data, revision: version })
  );
  if (auth !== getAuthRevision()) throw new Error('STALE');
  revision = saved.revision;
  return saved;
}

const domain = tenantDomainDtoSchema
  .omit({ agent_id: true, domain_type: true, auth_mode: true, cf_hostname_id: true, ssl_status: true })
  .extend({ agent: z.uuid() })
  .transform(({ agent, ...row }) => ({
    ...row,
    agent_id: key(agent),
    domain_type: 'custom' as const,
    auth_mode: 'manual_approval' as const,
    cf_hostname_id: '',
    ssl_status: '',
  }));
const domainList = z.object({
  items: z.array(domain),
  quota: z.object({
    allow_custom_domain: z.boolean(),
    max_custom_domains: z.int(),
    used_custom_domains: z.int(),
  }),
  domain_config: z.object({
    neutral_base_domain: z.string(),
    saas_cname_target: z.string(),
    cf_saas_enabled: z.boolean(),
  }),
});
export function domains(
  slug?: string
): Promise<Omit<z.infer<typeof domainList>, 'items'> & { items: TenantDomainItem[] }> {
  return api(
    domainList,
    session(),
    slug ? `/branches/domains?slug=${encodeURIComponent(slug)}` : '/branches/domains'
  );
}
export function bindDomain(payload: {
  hostname: string;
  is_primary?: boolean;
}): Promise<{ ok: boolean; domain: TenantDomainItem; message: string }> {
  return api(
    z.object({ ok: z.literal(true), domain, message: z.string() }),
    session(),
    '/branches/domains',
    post({ ...payload, slug: branchSlug() })
  );
}
export function changeDomain(
  id: number,
  payload: { action: string; expires_at?: string | null; note?: string }
): Promise<{ ok: boolean; domain: TenantDomainItem; message: string; status: string }> {
  return api(
    z.object({ ok: z.literal(true), status: z.string(), domain, message: z.string() }),
    session(),
    `/branches/domains/${id}`,
    post(payload)
  );
}
export function updateAgent(id: number, payload: Record<string, unknown>) {
  return api(ok, session(), '/branches/controls', post({ ...payload, buyer: skuFor(id) }));
}
const plugin = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.number(),
  config_json: z.string(),
  secrets_configured: z.record(z.string(), z.boolean()),
  updated_at: z.string(),
});
export type Plugin = z.infer<typeof plugin>;
type PluginPatch = { enabled?: boolean; config?: Record<string, unknown> };
export const channels = {
  list: (token: string) => api(z.object({ plugins: z.array(plugin) }), token, '/branches/plugins'),
  async save(token: string, id: string, payload: PluginPatch) {
    if (
      Object.values(payload.config ?? {}).some(
        (value) => value !== '' && value !== '0' && value !== undefined
      ) ||
      payload.enabled === undefined
    )
      throw new Error('INVALID');
    return api(ok, token, '/branches/plugins', post({ provider: id, enabled: payload.enabled }));
  },
};
export function listPlugins(token: string) {
  return channels.list(token);
}
export function savePlugin(token: string, id: string, payload: PluginPatch) {
  return channels.save(token, id, payload);
}
