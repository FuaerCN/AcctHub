import { z } from 'zod';
import { api } from '../../../shop';
import type {
  AdminOAuthProviderConfigDto,
  OAuthBindingItemDto,
  OAuthProvider,
  PublicOAuthProviderDto,
} from '../../shared/contracts/oauth.contract';
import { branchSession } from './branch';
import { call } from './connectors';
import { apiRequest, getAuthToken } from './http';
import { session } from './orders.api';
import { identify, leave, shop } from './platform';

const oidc = z.object({
  origin: z.string(),
  issuer: z.string(),
  client_id: z.string(),
  enabled: z.boolean(),
  version: z.int(),
});
const preview = z.object({
  callback_base_url: z.string(),
  providers: z.array(
    z.object({
      provider: z.enum(['google', 'github', 'qq', 'wechat_open', 'wechat_mp']),
      enabled: z.boolean(),
      client_id: z.string(),
      has_secret: z.boolean(),
      secret_masked: z.string(),
      callback_path: z.string(),
    })
  ),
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
    if (__ACCTHUB_SANDBOX__)
      return apiRequest<{ providers: PublicOAuthProviderDto[] }>('/api/auth/oauth/providers');
    const { enabled } = await api(status, '', `/oidc/status?slug=${encodeURIComponent(await shop())}`);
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
  async getSiteConfig(mode: 'admin' | 'agent'): Promise<SiteOAuthConfigPayload> {
    const token = mode === 'admin' ? session : branchSession;
    if (__ACCTHUB_SANDBOX__) return call(preview, 'oauth', undefined, token);
    const info = await call(oidc, 'oidc', undefined, token);
    return { callback_base_url: info.origin, providers: [], oidc: info };
  },
  async updateSiteConfig(
    mode: 'admin' | 'agent',
    payload: SiteOAuthConfigUpdatePayload
  ): Promise<SiteOAuthConfigPayload> {
    const token = mode === 'admin' ? session : branchSession;
    if (__ACCTHUB_SANDBOX__) return call(preview, 'oauth/save', payload, token);
    if (!payload.oidc) throw new Error('INVALID');
    const info = await call(oidc, 'oidc', payload.oidc, token);
    return { callback_base_url: info.origin, providers: [], oidc: info };
  },
};
