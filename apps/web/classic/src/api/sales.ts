import { z } from 'zod';
import { api } from '../../../shop';
import type { AdminOrderDetailResponse, AdminOrderSearchItem } from './admin-risk.api';
import { session } from './orders.api';
import { key, yuan } from './platform';

const phases = {
  review: 'risk_review',
  reserved: 'paid',
  claimed: 'delivered',
  refunded: 'refunded',
  revoked: 'revoked',
  forming: 'grouping',
};
const providers = {
  balance: 'balance',
  alipay: 'alipay_f2f',
  epay: 'epay',
  stripe: 'stripe',
  usdt: 'usdt_trc20',
};
const sale = z.object({
  id: z.uuid(),
  sku: z.uuid(),
  price: z.string(),
  discount: z.string(),
  promo: z.string().nullable(),
  commission: z.string(),
  coupon: z.string().nullable(),
  days: z.number(),
  customer: z.string(),
  created: z.string(),
  title: z.string(),
  channel: z.string(),
  phase: z.enum(['review', 'reserved', 'claimed', 'refunded', 'revoked', 'forming']),
  provider: z.enum(['balance', 'alipay', 'epay', 'stripe', 'usdt']),
});
function row(value: z.infer<typeof sale>): AdminOrderSearchItem {
  const amount = yuan(value.price);
  return {
    id: key(value.id),
    order_no: value.id,
    public_order_no: null,
    product_id: key(value.sku),
    product_title: value.title,
    spec_id: '',
    spec_name: '',
    quantity: 1,
    unit_price: yuan(String(BigInt(value.price) + BigInt(value.discount))),
    total_amount: amount,
    payment_fee_amount: 0,
    discount_amount: yuan(value.discount),
    promo_used_amount: yuan(value.promo ?? '0'),
    commission_amount: yuan(value.commission),
    contact_email: value.customer,
    buyer_ip: '',
    payment_method: providers[value.provider],
    channel: value.channel,
    status: phases[value.phase],
    risk_flag: value.phase === 'review' ? 'review' : '',
    risk_note: '',
    fulfillment_source: '',
    upstream_error: '',
    agent_id: null,
    tenant_slug: null,
    created_at: value.created,
  };
}
function param(map: Record<string, string>, name?: string) {
  return !name || name === 'all' ? 'all' : Object.keys(map).find((k) => map[k] === name);
}
export async function salePage(
  params: { q?: string; status?: string; payment_method?: string; page?: number; page_size?: number },
  signal?: AbortSignal
) {
  const page = params.page ?? 1,
    size = params.page_size ?? 50;
  const state = param(phases, params.status),
    provider = param(providers, params.payment_method);
  if (!state || !provider) throw new Error('INVALID');
  const q = new URLSearchParams({
    q: params.q ?? '',
    page: String(page),
    size: String(size),
    state,
    provider,
  });
  const data = await api(
    z.object({ total: z.number(), items: z.array(sale) }),
    session(),
    `/manage/sales?${q}`,
    { signal }
  );
  return { total: data.total, page, page_size: size, items: data.items.map(row) };
}
export async function saleDetail(id: string): Promise<AdminOrderDetailResponse> {
  const data = await api(
    z.object({ items: z.array(sale) }),
    session(),
    `/manage/sales?q=${z.uuid().parse(id)}`
  );
  const item = data.items.find((x) => x.id === id);
  if (!item) throw new Error('NOT_FOUND');
  return {
    order: {
      ...row(item),
      user_id: null,
      product_owner_agent_id: 0,
      coupon_code: item.coupon,
      coupon_discount: yuan(item.discount),
      settlement_mode: '',
      upstream_order_no: '',
      upstream_cost_total: 0,
      upstream_status: '',
      custom_inputs: {},
      delivered_payload: '',
      warranty_type: item.days ? 'days' : 'none',
      warranty_days: item.days,
      warranty_summary: '',
    },
    payment_intent: null,
  };
}
