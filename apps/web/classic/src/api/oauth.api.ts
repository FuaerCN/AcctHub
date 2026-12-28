import { z } from 'zod';
import { api } from '../../../shop';
import type {
  AdminOAuthProviderConfigDto,
  OAuthBindingItemDto,
  OAuthProvider,
  PublicOAuthProviderDto,
} from '../../shared/contracts/oauth.contract';
import { apiRequest, getAuthToken } from './http';
import { identify, leave, shop } from './platform';

export interface SiteOAuthConfigPayload {
  callback_base_url: string;
  providers: AdminOAuthProviderConfigDto[];
}

export interface SiteOAuthConfigUpdatePayload {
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
    if (__ACCTHUB_SANDBOX__)
      return apiRequest<{ providers: PublicOAuthProviderDto[] }>('/api/auth/oauth/providers');
    const { enabled } = await api(status, '', '/oidc/status');
    return { providers: enabled ? [{ provider: 'oidc', enabled }] : [] };
  },
  startAuthorize: async (input: {
    provider: LoginProvider;
    mode?: 'login' | 'bind';
    redirect_path?: string;
    referral_code?: string;
  }) => {
    if (__ACCTHUB_SANDBOX__ || input.provider !== 'oidc') throw new Error('UNAVAILABLE');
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
    if (__ACCTHUB_SANDBOX__) throw new Error('UNAVAILABLE');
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
    if (__ACCTHUB_SANDBOX__)
      return apiRequest<{ bindings: OAuthBindingItemDto[] }>('/api/auth/oauth/bindings');
    const { linked } = await api(status, getAuthToken() ?? '', '/oidc/status');
    return { bindings: linked ? [{ provider: 'oidc' }] : [] };
  },
  unbindMyProvider: async (provider: LoginProvider) => {
    if (__ACCTHUB_SANDBOX__ || provider !== 'oidc') throw new Error('UNAVAILABLE');
    return api(z.object({ ok: z.literal(true) }), getAuthToken() ?? '', '/oidc/link', { method: 'DELETE' });
  },
  getSiteConfig: (mode: 'admin' | 'agent') =>
    apiRequest<SiteOAuthConfigPayload>(
      mode === 'admin' ? '/api/admin/oauth/config' : '/api/agent/oauth/config',
      {},
      { admin: mode === 'admin' }
    ),

  updateSiteConfig: (mode: 'admin' | 'agent', payload: SiteOAuthConfigUpdatePayload) =>
    apiRequest<SiteOAuthConfigPayload>(
      mode === 'admin' ? '/api/admin/oauth/config' : '/api/agent/oauth/config',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
      { admin: mode === 'admin' }
    ),
};
