/**
 * 总控 SaaS 全局策略与分站多域名授权治理 API 客户端
 */

import { z } from 'zod';
import { api } from '../../../shop';
import type { GlobalSaasPolicy, TenantDomainItem } from '../types';
import { apiRequest } from './http';
import { session } from './orders.api';
import { key } from './platform';

export interface AdminTenantDomainRow extends TenantDomainItem {
  agent_status?: string | null;
}

export const tenantAdminApi = {
  getSaasPolicy: () => apiRequest<GlobalSaasPolicy>('/api/admin/saas-policy', {}, { admin: true }),

  updateSaasPolicy: (payload: Partial<GlobalSaasPolicy>) =>
    apiRequest<{ ok: boolean } & GlobalSaasPolicy>(
      '/api/admin/saas-policy',
      { method: 'PUT', body: JSON.stringify(payload) },
      { admin: true }
    ),

  listDomains: async (status?: string) => {
    const { items } = await api(
      z.object({ items: z.array(z.object({ slug: z.string(), domains: z.array(z.string()) })) }),
      session(),
      '/branches'
    );
    const domains: AdminTenantDomainRow[] = items.flatMap((branch) =>
      branch.domains.map(
        (hostname, i): AdminTenantDomainRow => ({
          id: key(`host:${hostname}`),
          agent_id: key(`branch:${branch.slug}`),
          agent_slug: branch.slug,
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
        })
      )
    );
    return { items: domains.filter((x) => !status || status === 'all' || x.status === status) };
  },
  authorizeDomain: (
    id: number,
    payload: {
      action: 'approve' | 'revoke' | 'sync' | 'set_expiry';
      expires_at?: string | null;
      note?: string;
    }
  ) =>
    apiRequest<{ ok: boolean; status: string; message?: string }>(
      `/api/admin/domains/${id}/authorize`,
      { method: 'POST', body: JSON.stringify(payload) },
      { admin: true }
    ),
};
