/**
 * 第三方 OAuth 快捷登录与账号绑定 TanStack Query v5 Hooks
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { OAuthProvider } from '../../shared/contracts/oauth.contract';
import { getCurrentHostScope } from '../api/http';
import { oauthApi, type SiteOAuthConfigUpdatePayload } from '../api/oauth.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';

export const oauthQueryKeys = {
  publicProviders: () => ['oauth', 'public-providers', getCurrentHostScope()] as const,
  myBindings: () => ['oauth', 'my-bindings', getCurrentHostScope()] as const,
  siteConfig: (mode: 'admin' | 'agent') => ['oauth', 'site-config', mode, getCurrentHostScope()] as const,
};

export function usePublicOAuthProvidersQuery(enabled = true) {
  return useQuery({
    queryKey: oauthQueryKeys.publicProviders(),
    queryFn: () => oauthApi.listPublicProviders(),
    enabled,
    staleTime: 60_000,
  });
}

export function useMyOAuthBindingsQuery(enabled = true) {
  return useQuery({
    queryKey: oauthQueryKeys.myBindings(),
    queryFn: () => oauthApi.listMyBindings(),
    enabled,
  });
}

export function useStartOAuthMutation() {
  return useMutation({
    mutationFn: (input: {
      provider: OAuthProvider;
      mode?: 'login' | 'bind';
      redirect_path?: string;
      referral_code?: string;
    }) => oauthApi.startAuthorize(input),
  });
}

export function useExchangeOAuthMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ticket: string) => oauthApi.exchangeTicket(ticket),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: oauthQueryKeys.myBindings() });
      void invalidateOuterStorefrontQueries({ me: true, catalog: false, bootstrap: false });
    },
  });
}

export function useUnbindOAuthMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (provider: OAuthProvider) => oauthApi.unbindMyProvider(provider),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: oauthQueryKeys.myBindings() });
    },
  });
}

export function useSiteOAuthConfigQuery(mode: 'admin' | 'agent') {
  return useQuery({
    queryKey: oauthQueryKeys.siteConfig(mode),
    queryFn: () => oauthApi.getSiteConfig(mode),
  });
}

export function useSaveSiteOAuthConfigMutation(mode: 'admin' | 'agent') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: SiteOAuthConfigUpdatePayload) => oauthApi.updateSiteConfig(mode, payload),
    onSuccess: (data) => {
      qc.setQueryData(oauthQueryKeys.siteConfig(mode), data);
      void qc.invalidateQueries({ queryKey: oauthQueryKeys.publicProviders() });
      void invalidateOuterStorefrontQueries({ me: false, catalog: false, bootstrap: true });
    },
  });
}
