import { z } from 'zod';
import { order } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { getStoredLocale } from '../i18n';
import { ApiRequestError } from './http';
import { ordersApi, record, session } from './orders.api';
import { identify, yuan } from './platform';
import { recharge } from './recharge.api';
import { supportApi } from './support.api';
/**
 * 会员中心（钱包、订单、CDK、工单、安全、2FA 保险箱）API 客户端
 */

import type { AccountAffiliateQuery } from '../../shared/contracts/account.contract';
import type { BatchTotpVaultInput, CreateTotpVaultInput } from '../../shared/index';
import type { OrderRecord, WalletTransactionRecord } from '../types';
import { apiRequest } from './http';

const vaultPath = '/account/vault';
const vaultRow = z.object({
  id: z.uuid(),
  issuer: z.string().default(''),
  account_name: z.string().default(''),
  secret: z.string(),
  digits: z.number().default(6),
  period: z.number().default(30),
  created_at: z.string().optional(),
});
function saveVault(items: BatchTotpVaultInput['items']) {
  return api(z.object({ ids: z.array(z.uuid()).min(1) }), session(), vaultPath, {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
}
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
  pending: number;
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
  affiliate: async (page: AccountAffiliateQuery): Promise<AccountAffiliateResponse> => {
    const cursor = new URLSearchParams({
      rewards: String(page.ledger_before_id ?? 0),
      transactions: String(page.promo_before_id ?? 0),
    });
    const data = await api(
      z.object({
        invite: z.uuid(),
        slug: z.string(),
        role: z.string(),
        count: z.int(),
        bps: z.int(),
        settled: z.string(),
        available: z.string(),
        nextOrders: z.int().nullable(),
        nextLines: z.int().nullable(),
        orders: z.array(
          z.object({
            reference: z.string(),
            price: z.string(),
            cents: z.string(),
            bps: z.int(),
            at: z.string(),
            revoked: z.boolean(),
          })
        ),
        lines: z.array(
          z.object({
            kind: z.string(),
            reference: z.string(),
            delta: z.string(),
            balance: z.string(),
            at: z.string(),
          })
        ),
      }),
      session(),
      `/referrals/history?${cursor}`
    );
    const types: Record<string, string> = {
      promo_reward: 'reward',
      promo_revoke: 'clawback',
      promo_refund: 'refund',
      promo_spend: 'spend',
      promo_reverse: 'refund',
    };
    const available = yuan(data.available);
    return {
      available_on_site: data.role === 'member',
      affiliate_enabled: data.bps > 0,
      commission_rate: data.bps / 10000,
      referral_code: data.invite,
      referral_path: `/?${new URLSearchParams({ shop: data.slug, ref: data.invite })}`,
      promo_balance: Math.max(0, available),
      pending: Math.max(0, -available),
      referred_count: data.count,
      settled_reward_total: yuan(data.settled),
      ledger_next_before_id: data.nextOrders,
      promo_next_before_id: data.nextLines,
      ledgers: data.orders.map((o, i) => ({
        id: (page.ledger_before_id ?? 0) + i + 1,
        order_no: `…${o.reference}`,
        order_amount: yuan(o.price),
        commission_rate: o.bps / 10000,
        reward_amount: yuan(o.cents),
        clawed_back_amount: o.revoked ? yuan(o.cents) : 0,
        status: o.revoked ? 'clawed_back' : 'settled',
        created_at: new Date(o.at).toLocaleString(getStoredLocale()),
      })),
      promo_transactions: data.lines.map((l, i) => ({
        id: (page.promo_before_id ?? 0) + i + 1,
        type: types[l.kind] ?? l.kind,
        amount: yuan(l.delta),
        balance_after: yuan(l.balance),
        ref_no: l.reference,
        note: new Date(l.at).toLocaleString(getStoredLocale()),
        created_at: l.at,
      })),
    };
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
  createRechargeIntent: (input: Parameters<typeof recharge>[0]) => recharge(input),
  redeemCdk: async (code: string, _challenge?: string) => {
    const token = session();
    const { cents } = await api(z.object({ cents: z.string() }), token, '/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    return { ok: true, added: yuan(cents), code, balance: (await identify(token)).balance };
  },
  listTickets: supportApi.list,
  createTicket: supportApi.create,
  getTicket: supportApi.get,
  replyTicket: supportApi.reply,
  closeTicket: supportApi.close,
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
    api(z.object({ items: z.array(vaultRow) }), session(), vaultPath, { signal }),
  async totpVaultAdd(payload: CreateTotpVaultInput) {
    const { ids } = await saveVault([payload]);
    return { ok: true, item: vaultRow.parse({ ...payload, id: ids[0] }) };
  },
  async totpVaultBatch(items: BatchTotpVaultInput['items']) {
    const { ids } = await saveVault(items);
    return { ok: true, imported: ids.length };
  },
  totpVaultDelete: (id: string) =>
    api(z.object({ ok: z.boolean() }), session(), `/account/vault/${z.uuid().parse(id)}`, {
      method: 'DELETE',
    }),
};
