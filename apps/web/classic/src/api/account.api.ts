import { z } from 'zod';
import { order } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { ApiRequestError } from './http';
import { ordersApi, record, session } from './orders.api';
import { identify, yuan } from './platform';
/**
 * 会员中心（钱包、订单、CDK、工单、安全、2FA 保险箱）API 客户端
 */

import type {
  AccountAffiliateQuery,
  AccountRechargeIntentInput,
} from '../../shared/contracts/account.contract';
import type { BatchTotpVaultInput, CreateTotpVaultInput } from '../../shared/index';
import type {
  OrderRecord,
  PaymentIntentInfo,
  SupportTicketRecord,
  TicketMessageRecord,
  TotpVaultItem,
  WalletTransactionRecord,
} from '../types';
import { apiRequest } from './http';

export interface AccountSummaryResponse {
  balance: number;
  monthly_spend: number;
  total_orders: number;
  open_tickets: number;
  recent_orders: OrderRecord[];
  recent_transactions: WalletTransactionRecord[];
}

export interface AccountSecurityResponse {
  email: string;
  display_name: string;
  role: string;
  totp_enabled?: boolean;
  sessions: Array<{ id: string; current: boolean; issued: Date; expires: Date }>;
}

export interface AccountAffiliateResponse {
  available_on_site: boolean;
  affiliate_enabled: boolean;
  commission_rate: number;
  min_order_amount: number;
  max_reward?: number;
  referral_code: string | null;
  referral_path: string | null;
  promo_balance: number;
  referred_count: number;
  settled_reward_total: number;
  ledger_next_before_id: number | null;
  promo_next_before_id: number | null;
  ledgers: Array<{
    id: number;
    order_no: string;
    order_amount: number;
    commission_rate: number;
    reward_amount: number;
    clawed_back_amount: number;
    status: string;
    created_at: string;
  }>;
  promo_transactions: Array<{
    id: number;
    type: string;
    amount: number;
    balance_after: number;
    ref_no: string;
    note: string;
    created_at: string;
  }>;
}

const account = z.object({
  counts: z.object({ total: z.number(), spend: z.string(), open: z.number() }),
  wallet: z.string(),
  orders: z.array(order),
  lines: z.array(z.object({ event: z.string(), at: z.string(), delta: z.string() })),
});
async function overview() {
  const data = await api(account, session(), '/finance/overview');
  let running = BigInt(data.wallet);
  const transactions = data.lines.map(({ event, at, delta }, index) => {
    const balance_after = yuan(running.toString());
    running -= BigInt(delta);
    const kind = event.split(':')[0];
    const types: Record<string, string> = {
      reserve: 'order_pay',
      voucher: 'cdk_redeem',
      receipt: 'recharge',
      refund: 'order_refund',
    };
    return {
      id: index + 1,
      type: types[kind] ?? kind,
      amount: yuan(delta),
      balance_after,
      ref_no: event,
      note: '',
      created_at: at,
    };
  });
  return {
    balance: yuan(data.wallet),
    monthly_spend: yuan(data.counts.spend),
    total_orders: data.counts.total,
    open_tickets: data.counts.open,
    recent_orders: data.orders.map(record),
    recent_transactions: transactions,
  };
}
export const accountApi = {
  summary: overview,
  affiliate: (page: AccountAffiliateQuery) => {
    const cursor = new URLSearchParams();
    if (page.ledger_before_id !== undefined) cursor.set('ledger_before_id', String(page.ledger_before_id));
    if (page.promo_before_id !== undefined) cursor.set('promo_before_id', String(page.promo_before_id));
    return apiRequest<AccountAffiliateResponse>(`/api/account/affiliate${cursor.size ? `?${cursor}` : ''}`);
  },
  orders: async (cursor?: number) => {
    const page = await ordersApi.lookupOrders({ cursor });
    return { orders: page.orders.filter((x) => 'order_no' in x), next_cursor: page.next_cursor ?? null };
  },
  transactions: async (type?: string) => {
    const { balance, recent_transactions } = await overview();
    return {
      balance,
      transactions: recent_transactions.filter((x) => !type || type === 'all' || x.type === type),
    };
  },
  createRechargeIntent: (input: AccountRechargeIntentInput) =>
    apiRequest<{ ok: boolean; requires_payment: boolean; payment_intent: PaymentIntentInfo }>(
      '/api/account/recharge/intent',
      { method: 'POST', body: JSON.stringify(input) }
    ),
  redeemCdk: async (code: string, _challenge?: string) => {
    const token = session();
    const { cents } = await api(z.object({ cents: z.string() }), token, '/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    return { ok: true, added: yuan(cents), code, balance: (await identify(token)).balance };
  },
  listTickets: () => apiRequest<{ tickets: SupportTicketRecord[] }>('/api/account/tickets'),
  createTicket: (payload: { order_no?: string; category?: string; subject: string; content: string }) =>
    apiRequest<{ ok: boolean; id: number; ticket_no: string }>('/api/account/tickets', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getTicket: (id: number) =>
    apiRequest<{ ticket: SupportTicketRecord; messages: TicketMessageRecord[] }>(
      `/api/account/tickets/${id}`
    ),
  replyTicket: (id: number, content: string) =>
    apiRequest<{ ok: boolean }>(`/api/account/tickets/${id}/reply`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),
  closeTicket: (id: number) =>
    apiRequest<{ ok: boolean }>(`/api/account/tickets/${id}/close`, { method: 'POST' }),
  security: async (): Promise<AccountSecurityResponse> => {
    const token = session();
    const me = await identify(token);
    const { enabled, sessions } = await api(
      z.object({
        enabled: z.boolean(),
        sessions: z.array(
          z.object({ id: z.uuid(), current: z.boolean(), issued: z.coerce.date(), expires: z.coerce.date() })
        ),
      }),
      token,
      '/auth/security'
    );
    return {
      display_name: me.display_name,
      role: me.role,
      email: me.email,
      totp_enabled: enabled,
      sessions,
    };
  },
  revoke: (id: string) =>
    api(z.object({ ok: z.literal(true) }), session(), `/auth/sessions/${z.uuid().parse(id)}`, {
      method: 'DELETE',
    }),
  updateProfile: (display_name: string) =>
    apiRequest<{ ok: boolean; display_name: string }>('/api/account/profile', {
      method: 'PUT',
      body: JSON.stringify({ display_name }),
    }),
  updatePassword: async (currentPassword: string, newPassword: string, code?: string) => {
    const token = session();
    if (!code && (await api(z.object({ enabled: z.boolean() }), token, '/auth/security')).enabled)
      throw new ApiRequestError('TOTP', 401, 'TOTP_REQUIRED');
    return api(z.object({ ok: z.literal(true) }), token, '/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, code: code || undefined }),
    });
  },
  totpVaultList: (signal?: AbortSignal) =>
    apiRequest<{ items: TotpVaultItem[] }>('/api/account/totp-vault', { signal }),
  totpVaultAdd: (payload: CreateTotpVaultInput) =>
    apiRequest<{ ok: boolean; item: TotpVaultItem }>('/api/account/totp-vault', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  totpVaultBatch: (items: BatchTotpVaultInput['items']) =>
    apiRequest<{ ok: boolean; imported: number }>('/api/account/totp-vault/batch', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  totpVaultDelete: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/account/totp-vault/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
