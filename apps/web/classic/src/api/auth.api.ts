import { z } from 'zod';
import { api } from '../../../shop';
import { getStoredLocale } from '../i18n';
import { getAuthToken } from './http';
import { enter, identify, leave, shop } from './platform';
/**
 * 认证与租户隔离会话（Auth）领域 API 客户端
 */

export const authApi = {
  me: async (signal?: AbortSignal) => ({ user: await identify(getAuthToken() ?? '', signal) }),
  logout: leave,
  login: (email: string, password: string, _turnstile?: string, code?: string) =>
    enter({ action: 'login', email, password, code: code || undefined }),
  register: (email: string, password: string, name: string, _turnstile?: string, invite?: string) =>
    enter({
      action: 'register',
      email,
      password,
      displayName: name.trim() || undefined,
      invite: invite || undefined,
    }),
  issueSso: async (redirect_path = '/agent', challenge?: string) => {
    if (__ACCTHUB_SANDBOX__) return { redirect_url: '/agent' };
    return api(z.object({ redirect_url: z.string() }), getAuthToken() ?? '', '/auth/sso/issue', {
      method: 'POST',
      body: JSON.stringify({ redirect_path, challenge }),
    });
  },
  prepareSso: async () => {
    if (__ACCTHUB_SANDBOX__) throw new Error('UNAVAILABLE');
    return api(z.object({ redirect_url: z.string() }), '', '/auth/sso/prepare', { method: 'POST' });
  },
  exchangeSso: async (ticket: string) => {
    if (__ACCTHUB_SANDBOX__) throw new Error('UNAVAILABLE');
    const { token } = await api(z.object({ token: z.string() }), '', '/auth/sso/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket }),
    });
    try {
      return { token, user: await identify(token) };
    } catch (err) {
      await leave(token).catch(() => undefined);
      throw err;
    }
  },

  forgotPassword: async (email: string) =>
    api(z.object({ ok: z.literal(true) }), '', '/auth/mail/request', {
      method: 'POST',
      body: JSON.stringify({ slug: await shop(), email, lang: getStoredLocale() }),
    }),

  resetPassword: async (email: string, reset: string, password: string, code?: string) =>
    api(z.object({ ok: z.literal(true) }), '', '/auth/mail/reset', {
      method: 'POST',
      body: JSON.stringify({
        slug: await shop(),
        email,
        reset,
        password,
        code: code?.trim() || undefined,
        lang: getStoredLocale(),
      }),
    }),
  changePassword: (currentPassword: string, newPassword: string, code?: string) =>
    api(z.object({ ok: z.literal(true) }), getAuthToken() ?? '', '/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, code: code?.trim() || undefined }),
    }),
};
