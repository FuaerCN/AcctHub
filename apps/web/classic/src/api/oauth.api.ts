import { z } from 'zod';
import { api } from '../../../shop';
import type { AdminOAuthProviderConfigDto, OAuthProvider } from '../../shared/contracts/oauth.contract';
import { branchSession } from './branch';
import { call } from './connectors';
import { getAuthToken } from './http';
import { session } from './orders.api';
import { identify, leave, shop } from './platform';

const oidc = z.object({
  origin: z.string(),
  issuer: z.string(),
  client_id: z.string(),
  enabled: z.boolean(),
  version: z.int(),
});

export interface SiteOAuthConfigPayload {
  oidc?: z.infer<typeof oidc>;
  callback_base_url: string;
  providers: AdminOAuthProviderConfigDto[];
}

export interface SiteOAuthConfigUpdatePayload {
  oidc?: { version: number; enabled: boolean };
  callback_base_url?: string;
  providers: Partial<
    Record<
      OAuthProvider,
      {
        enabled: boolean;
        client_id?: string;
        client_secret?: string;
        clear_secret?: boolean;
      }
    >
  >;
}

export type LoginProvider = OAuthProvider | 'oidc';
const status = z.object({ enabled: z.boolean(), linked: z.boolean() });
const verified = z.union([z.object({ token: z.string() }), z.object({ factorRequired: z.literal(true) })]);
export const oauthApi = {
  listPublicProviders: async (): Promise<{
    providers: Array<{ provider: LoginProvider; enabled: boolean }>;
  }> => {
    const { enabled } = await api(status, '', `/oidc/status?slug=${encodeURIComponent(await shop())}`);
    return { providers: enabled ? [{ provider: 'oidc', enabled }] : [] };
  },
  startAuthorize: async (input: {
    provider: LoginProvider;
    mode?: 'login' | 'bind';
    redirect_path?: string;
    referral_code?: string;
  }) => {
    if (input.provider !== 'oidc') throw new Error('UNAVAILABLE');
    const mode = input.mode === 'bind' ? 'link' : 'login';
    const { redirect } = await api(
      z.object({ redirect: z.url() }),
      mode === 'link' ? (getAuthToken() ?? '') : '',
      '/oidc/start',
      { method: 'POST', body: JSON.stringify({ slug: await shop(), mode }) }
    );
    if (new URL(redirect).protocol !== 'https:') throw new Error('INVALID');
    sessionStorage.setItem('accthub.oidc.return', input.redirect_path ?? '/');
    return { authorize_url: redirect };
  },
  complete: async (code?: string) => {
    const result = await api(verified, '', '/oidc/complete', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    if ('factorRequired' in result) return result;
    try {
      return { token: result.token, user: await identify(result.token) };
    } catch (error) {
      await leave(result.token).catch(() => undefined);
      throw error;
    }
  },
  listMyBindings: async (): Promise<{
    bindings: Array<{ provider: LoginProvider; nickname?: string; email?: string }>;
  }> => {
    const { linked } = await api(status, getAuthToken() ?? '', '/oidc/status');
    return { bindings: linked ? [{ provider: 'oidc' }] : [] };
  },
  unbindMyProvider: async (provider: LoginProvider) => {
    if (provider !== 'oidc') throw new Error('UNAVAILABLE');
    return api(z.object({ ok: z.literal(true) }), getAuthToken() ?? '', '/oidc/link', { method: 'DELETE' });
  },
  async getSiteConfig(mode: 'admin' | 'agent'): Promise<SiteOAuthConfigPayload> {
    const token = mode === 'admin' ? session : branchSession;

    const info = await call(oidc, 'oidc', undefined, token);
    return { callback_base_url: info.origin, providers: [], oidc: info };
  },
  async updateSiteConfig(
    mode: 'admin' | 'agent',
    payload: SiteOAuthConfigUpdatePayload
  ): Promise<SiteOAuthConfigPayload> {
    const token = mode === 'admin' ? session : branchSession;

    if (!payload.oidc) throw new Error('INVALID');
    const info = await call(oidc, 'oidc', payload.oidc, token);
    return { callback_base_url: info.origin, providers: [], oidc: info };
  },
};
