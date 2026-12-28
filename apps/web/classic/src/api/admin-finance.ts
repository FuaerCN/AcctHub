import { z } from 'zod';
import { api } from '../../../shop';
import type { AdminOverview } from '../features/admin/admin.types';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { key, yuan } from './platform';

const coupon = z.object({
  id: z.uuid(),
  code: z.string(),
  label: z.string(),
  cents: z.string().nullable(),
  bps: z.int().nullable(),
  minimum: z.string(),
  active: z.boolean(),
  revision: z.int(),
  quota: z.int(),
  used: z.int(),
  created: z.string().nullable(),
  expires: z.string().nullable(),
});
const voucher = z.object({
  id: z.uuid(),
  hint: z.string(),
  cents: z.string(),
  issued: z.string(),
  redeemed: z.string().nullable(),
  email: z.string().nullable(),
  note: z.string(),
});
const payment = z.object({
  id: z.uuid(),
  buyer: z.uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  cents: z.string(),
  state: z.string(),
  createdAt: z.string(),
  reviewedAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  reference: z.string().nullable(),
  channel: z.string().nullable(),
  gateway: z.string().nullable(),
});
const report = z.object({
  report: z.object({ sales: z.string(), tierIncome: z.string() }),
  withdrawals: z.array(payment),
});
const ok = z.object({ ok: z.literal(true) });
const ids = new Map<number, { id: string; version: number; kind: string; cents?: string }>();
if (typeof window !== 'undefined') subscribeAuthChanges(() => ids.clear());
function remember(kind: string, id: string, version = 0, cents?: string) {
  const k = key(`${kind}:${getAuthRevision()}:${id}:${version}`);
  ids.set(k, { id, version, kind, cents });
  return k;
}
function read(kind: string, id: number) {
  const item = ids.get(id);
  if (!item || item.kind !== kind) throw new Error('STALE');
  return item;
}
export async function adminFunds(
  signal?: AbortSignal
): Promise<
  Pick<AdminOverview, 'withdrawals' | 'coupons' | 'cdks'> & { totals: z.infer<typeof report>['report'] }
> {
  const token = session(),
    revision = getAuthRevision();
  const { report: totals, withdrawals } = await api(report, token, '/finance', { signal });
  const coupons = await api(z.array(coupon), token, '/manage/coupons', { signal });
  const codes = await api(z.array(voucher), token, '/manage/vouchers', { signal });
  if (revision !== getAuthRevision()) throw new Error('STALE');
  return {
    totals,
    withdrawals: withdrawals.map((w) => ({
      id: remember('withdrawal', w.id, 0, w.cents),
      agent_id: key(w.buyer),
      user_id: key(w.buyer),
      owner_email: w.email,
      agent_brand: w.displayName || w.email,
      amount: yuan(w.cents),
      channel: w.channel ?? '',
      account_info: '',
      account_name: w.displayName ?? '',
      status: w.state,
      admin_note: w.gateway ?? w.reference ?? '',
      created_at: w.createdAt,
      processed_at: w.paidAt ?? w.reviewedAt,
    })),
    coupons: coupons.map((c) => ({
      id: remember('coupon', c.id, c.revision),
      code: c.code,
      name: c.label || c.code,
      discount_type: c.bps === null ? 'fixed' : 'percent',
      discount_value: c.bps === null ? yuan(z.string().parse(c.cents)) : c.bps / 100,
      min_order_amount: yuan(c.minimum),
      max_uses: c.quota,
      used_count: c.used,
      expires_at: c.expires,
      is_active: Number(c.active),
      created_at: c.created ?? '—',
    })),
    cdks: codes.map((v) => ({
      id: remember('voucher', v.id),
      code: v.hint || '••••',
      amount: yuan(v.cents),
      status: v.redeemed ? 'used' : 'available',
      used_by_email: v.email,
      used_at: v.redeemed,
      batch_note: v.note,
      created_at: v.issued,
    })),
  };
}
function units(amount: number) {
  const n = Math.round(amount * 100);
  if (n < 0 || !Number.isSafeInteger(n) || n / 100 !== amount) throw new Error('INVALID');
  return String(n);
}
const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) });
function update(id: number, active: boolean | null) {
  const ref = read('coupon', id);
  return api(ok, session(), `/manage/coupons/${ref.id}`, post({ active, revision: ref.version }));
}
export const financeActions = {
  reviewWithdrawal: async (
    id: number,
    payload: { action: 'approved' | 'rejected' | 'paid' | 'send'; admin_note?: string }
  ) => {
    const ref = read('withdrawal', id);
    const action = { approved: 'approve', rejected: 'reject', paid: 'pay', send: 'send' }[payload.action];
    const body =
      action === 'pay'
        ? { reference: payload.admin_note?.trim() }
        : action === 'send'
          ? { confirm: true, cents: ref.cents }
          : {};
    return api(ok, session(), `/withdrawals/${ref.id}/${action}`, post(body));
  },
  createCoupon: async (payload: {
    code?: string;
    name: string;
    discount_type: 'fixed' | 'percent';
    discount_value: number;
    min_order_amount: number;
    max_uses: number;
    expires_at?: string;
  }) => {
    const code = payload.code || crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
    const row = await api(
      z.object({ id: z.uuid(), code: z.string() }),
      session(),
      '/manage/coupons',
      post({
        code,
        label: payload.name,
        value: units(payload.discount_value),
        percent: payload.discount_type === 'percent',
        minimum: units(payload.min_order_amount),
        limit: payload.max_uses,
        expires: payload.expires_at,
      })
    );
    return { ok: true, code: row.code, id: remember('coupon', row.id) };
  },
  toggleCoupon: (id: number, is_active: number) =>
    update(id, z.union([z.literal(0), z.literal(1)]).parse(is_active) === 1),
  deleteCoupon: (id: number) => update(id, null),
  generateCdks: async (payload: { amount: number; count: number; batch_note?: string; prefix?: string }) => {
    const { codes } = await api(
      z.object({ codes: z.array(z.string()) }),
      session(),
      '/manage/vouchers',
      post({
        cents: units(payload.amount),
        count: payload.count,
        note: payload.batch_note,
        prefix: payload.prefix,
      })
    );
    return { ok: true, generated: codes, count: codes.length };
  },
  deleteCdk: (id: number) =>
    api(ok, session(), `/manage/vouchers/${read('voucher', id).id}`, { method: 'DELETE' }),
};
