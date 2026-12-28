import { z } from 'zod';
import { api } from '../../../shop';
import { hookApi } from './connectors';
import { getAuthToken } from './http';
import { listChoices } from './selection';

export const extensionsApi = {
  listSelectableCards: (product: string, spec?: string) => listChoices(getAuthToken() ?? '', product, spec),
  // 管理员 2FA
  getAdmin2FaStatus: () =>
    api(
      z.object({ enabled: z.boolean(), available: z.boolean(), remaining: z.number() }),
      getAuthToken() ?? '',
      '/auth/security'
    ),
  setupAdmin2Fa: async (password: string) => {
    const { uri } = await api(z.object({ uri: z.string() }), getAuthToken() ?? '', '/auth/mfa/start', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    const secret = z.string().min(1).parse(new URL(uri).searchParams.get('secret'));
    return { secret, otpauth_url: uri };
  },
  enableAdmin2Fa: (code: string) =>
    api(z.object({ codes: z.array(z.string()).min(1) }), getAuthToken() ?? '', '/auth/mfa/confirm', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  disableAdmin2Fa: (password: string, code: string) =>
    api(z.object({ ok: z.literal(true) }), getAuthToken() ?? '', '/auth/mfa/disable', {
      method: 'POST',
      body: JSON.stringify({ password, code }),
    }),

  // 业务出站 Webhook
  ...hookApi,
};
