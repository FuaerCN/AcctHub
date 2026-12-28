import { z } from 'zod';
import { api } from '../../../shop';
import type {
  BusinessWebhookEvent,
  OutboundWebhookDto,
  SelectableCardPublicDto,
} from '../../shared/contracts/extensions.contract';
import { apiRequest, getAuthToken } from './http';

export const extensionsApi = {
  listSelectableCards: (productIdOrSlug: string, specId?: string) => {
    const qs = specId ? `?spec_id=${encodeURIComponent(specId)}` : '';
    return apiRequest<{
      allow_card_selection: boolean;
      default_select_fee: number;
      cards: SelectableCardPublicDto[];
    }>(`/api/storefront/products/${encodeURIComponent(productIdOrSlug)}/selectable-cards${qs}`);
  },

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
  listWebhooks: () =>
    apiRequest<{ webhooks: OutboundWebhookDto[] }>('/api/admin/webhooks', {}, { admin: true }),
  createWebhook: (payload: {
    name: string;
    url: string;
    secret?: string;
    events: BusinessWebhookEvent[];
    enabled?: boolean;
    allow_fulfill_override?: boolean;
  }) =>
    apiRequest<{ ok: boolean; webhook: OutboundWebhookDto }>(
      '/api/admin/webhooks',
      { method: 'POST', body: JSON.stringify(payload) },
      { admin: true }
    ),
  deleteWebhook: (id: number) =>
    apiRequest<{ ok: boolean }>(`/api/admin/webhooks/${id}`, { method: 'DELETE' }, { admin: true }),
  testWebhook: (id: number) =>
    apiRequest<{ ok: boolean; status: number; error: string }>(
      `/api/admin/webhooks/${id}/test`,
      { method: 'POST' },
      { admin: true }
    ),
};
