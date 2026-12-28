/**
 * 总控 SaaS 全局策略与分站多域名授权治理 API 客户端
 */

import type { GlobalSaasPolicy, TenantDomainItem } from '../types';
import { changeDomain, domains, readPolicy, savePolicy } from './governance';
export interface AdminTenantDomainRow extends TenantDomainItem {
  agent_status?: string | null;
}

export const tenantAdminApi = {
  getSaasPolicy: (): Promise<GlobalSaasPolicy> => readPolicy(),
  updateSaasPolicy: (payload: Partial<GlobalSaasPolicy>): Promise<{ ok: boolean } & GlobalSaasPolicy> =>
    savePolicy(payload),
  listDomains: async (status?: string) => {
    const { items } = await domains();
    return {
      items: items.filter(
        (d) => !status || status === 'all' || status === d.status
      ) as AdminTenantDomainRow[],
    };
  },
  authorizeDomain: (
    id: number,
    payload: {
      action: 'approve' | 'revoke' | 'sync' | 'set_expiry';
      expires_at?: string | null;
      note?: string;
    }
  ): Promise<{ ok: boolean; status: string; message?: string }> => changeDomain(id, payload),
};
