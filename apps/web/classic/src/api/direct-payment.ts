import { z } from 'zod';
import { collectorProviders, paymentRestriction } from '../../../../../packages/contracts/payment-policy';
import { type BuyCommand, checkout } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { paymentRequest } from '../../../tender';
import { host } from '../host';
import type { OrderRecord, PaymentIntentInfo } from '../types';
import { currentReceipt, type Method, recharge } from './recharge.api';

export const methods = {
  stripe: 'Stripe',
  alipay: 'Alipay',
  epay_alipay: 'Epay · Alipay',
  epay_wxpay: 'Epay · WeChat Pay',
  usdt_trc20: 'USDT · TRC20',
  usdt_erc20: 'USDT · ERC20',
  usdt_bep20: 'USDT · BEP20',
};
const channel = z.enum([
  'stripe',
  'alipay',
  'epay_alipay',
  'epay_wxpay',
  'usdt_trc20',
  'usdt_erc20',
  'usdt_bep20',
]);
export async function directMethods(token: string) {
  const ids = await api(z.array(channel), token, '/checkout/methods');
  return ids.map((id) => ({ id, name: methods[id], enabled: 1, description: '' }));
}
const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const source = z.enum(['stripe', 'alipay', 'epay', 'usdt']);
function method(name: string): Method {
  if (name === 'stripe') return 'Stripe';
  if (name === 'alipay') return 'Alipay';
  if (name.startsWith('epay_')) return 'Epay';
  return z.enum(['TRC20', 'ERC20', 'BEP20']).parse(name.slice(5).toUpperCase());
}
export async function startCheckout(token: string, command: BuyCommand, name: string, wallet = '0') {
  const selected = channel.parse(host.checkout?.channel(name) ?? name);
  const external = String(BigInt(command.expectedCents) - BigInt(command.promoCents ?? 0) - BigInt(wallet));
  if (command.collector && wallet !== '0') throw new Error('FORBIDDEN');
  const reason = paymentRestriction(
    host.checkout?.protocol?.(name) ?? selected.split('_')[0],
    BigInt(external),
    { collector: command.collector ? collectorProviders : undefined }
  );
  if (reason) throw new Error(reason === 'merchant' ? 'FORBIDDEN' : 'INVALID');
  const held = await api(checkout, token, '/checkout', post(command));
  if (
    held.requestId !== command.requestId ||
    held.expectedCents !== command.expectedCents ||
    (held.promoCents ?? '0') !== (command.promoCents ?? '0') ||
    (held.collector ?? undefined) !== command.collector ||
    held.sku !== command.sku
  )
    throw new Error('CONFLICT');
  return payHeld(token, held, selected, name, external);
}

async function payHeld(
  token: string,
  held: z.infer<typeof checkout>,
  selected: z.infer<typeof channel>,
  methodName?: string,
  external = held.expectedCents
) {
  if (
    paymentRestriction(selected.split('_')[0], BigInt(external), {
      collector: held.collector ? collectorProviders : undefined,
    })
  )
    throw new Error('CONFLICT');
  const [type, variant] = selected.split('_');
  const provider = source.parse(type);
  const network = method(selected);
  const request = await paymentRequest(
    token,
    { id: held.requestId, cents: external },
    provider,
    provider === 'usdt' ? network : variant
  );
  if (request.cents !== external) throw new Error('CONFLICT');
  const receipt: import('./recharge.api').Receipt = host.checkout
    ? { id: request.requestId, method: network, cents: request.cents, state: 'pending' }
    : await recharge(
        {
          ...request,
          method: network,
          channel: variant === 'wxpay' ? 'wxpay' : 'alipay',
        },
        token
      );
  host.checkout?.prepare(request.requestId, methodName, held.title);
  const amount = Number(request.cents) / 100;
  const intent: PaymentIntentInfo = {
    intent_no: request.requestId,
    biz_type: 'order',
    biz_ref: held.requestId,
    provider: selected,
    currency: receipt.chain ? 'USDT' : 'CNY',
    amount_cny: amount,
    pay_amount: receipt.chain ? Number(receipt.chain.units) / 10000 : amount,
    pay_url: receipt.url ?? '',
    qr_content: receipt.chain?.address ?? receipt.qr ?? '',
    form: receipt.form,
    expires_at: held.expiresAt.toISOString(),
    chainState: receipt.chain?.state,
    contract: receipt.chain?.contract,
    required: receipt.chain?.required,
    status: 'pending',
    ...(!host.checkout ? { receiptId: receipt.id } : {}),
  };
  const order: OrderRecord = {
    order_no: held.requestId,
    product_title: held.title,
    spec_name: '',
    quantity: 1,
    unit_price: Number(held.expectedCents) / 100,
    total_amount: Number(held.expectedCents) / 100,
    payment_method: selected,
    status: 'pending',
    contact_email: '',
    delivered_payload: '',
    created_at: '',
  };
  return { requires_payment: true, payment_intent: intent, order };
}
const payment = z.object({
  id: z.uuid(),
  checkoutId: z.uuid(),
  provider: source,
  method: z.string(),
  cents: z.string(),
  state: z.enum(['pending', 'applied', 'unallocated']),
  checkout: z.enum(['pending', 'paid', 'expired', 'cancelled']),
  expires: z.string(),
  chainState: z.enum(['open', 'review', 'paid', 'rejected']).nullish(),
  paidAt: z.string().nullable(),
  orderId: z.uuid().nullable(),
});
export async function inspectPayment(
  token: string,
  id: string,
  receiptId?: string
): Promise<{ intent: PaymentIntentInfo; orderId: string | null }> {
  const path = `/checkout/intents/${z.uuid().parse(id)}`;
  const row = await api(payment, token, path);
  if (row.id !== id) throw new Error('CONFLICT');
  const selected = channel.parse(row.method ? `${row.provider}_${row.method.toLowerCase()}` : row.provider);
  if (receiptId && row.state === 'pending' && row.checkout === 'pending' && row.provider !== 'usdt') {
    await currentReceipt(
      { method: method(selected), id: z.uuid().parse(receiptId), state: 'pending', cents: row.cents },
      true,
      undefined,
      token
    );
    return inspectPayment(token, id);
  }
  const amount = Number(row.cents) / 100;
  const intent: PaymentIntentInfo = {
    intent_no: row.id,
    biz_type: 'order',
    biz_ref: row.checkoutId,
    provider: selected,
    currency: 'CNY',
    amount_cny: amount,
    pay_amount: amount,
    pay_url: '',
    qr_content: '',
    expires_at: row.expires,
    chainState: row.chainState ?? undefined,
    paid_at: row.paidAt,
    status:
      row.state !== 'pending'
        ? 'paid'
        : row.checkout === 'pending' && row.chainState !== 'rejected'
          ? 'pending'
          : 'expired',
    fulfill_status: row.state === 'applied' ? 'done' : row.state === 'unallocated' ? 'failed' : 'pending',
  };
  return { intent, orderId: row.orderId };
}

export async function resumeCheckout(token: string, id: string) {
  const held = await api(checkout.nullable(), token, '/checkout');
  if (!held || held.requestId !== id) return null;
  const results = await api(
    z.object({
      items: z.array(
        z.object({
          payments: z.array(payment.pick({ provider: true, method: true, state: true, cents: true })),
        })
      ),
    }),
    token,
    `/checkout/results?id=${id}`
  );
  const candidate = results.items[0]?.payments[0];
  if (candidate?.state !== 'pending') return null;
  const selected = candidate.method
    ? `${candidate.provider}_${candidate.method.toLowerCase()}`
    : candidate.provider;
  // 恢复只复用已锁定的结算和渠道单，不能用缺少购买表单的指令重建结算。
  return payHeld(token, held, channel.parse(selected), undefined, candidate.cents);
}

export async function startCart(
  token: string,
  items: Pick<BuyCommand, 'sku' | 'expectedCents' | 'instant' | 'requestId'>[],
  name: string,
  collector?: string
) {
  const selected = channel.parse(host.checkout?.channel(name) ?? name);
  const held = await api(checkout, token, '/checkout/cart', post({ items, collector }));
  if (
    !items.some((i) => i.requestId === held.requestId) ||
    (held.collector ?? undefined) !== collector ||
    BigInt(held.expectedCents) !== items.reduce((s, i) => s + BigInt(i.expectedCents), 0n)
  )
    throw new Error('CONFLICT');
  return payHeld(token, held, selected, name);
}
const entry = z.object({
  cartHead: z.uuid().nullish(),
  id: z.uuid(),
  title: z.string(),
  collector: z.object({ id: z.uuid(), name: z.string() }).nullish(),
  state: payment.shape.checkout,
  orderId: z.uuid().nullable(),
  price: z.string(),
  payments: z.array(payment.pick({ provider: true, state: true, id: true })),
});
export async function cartPayment(token: string, id: string, signal: AbortSignal) {
  const { items } = await api(
    z.object({ items: z.array(entry) }),
    token,
    `/checkout/results?id=${z.uuid().parse(id)}`,
    { signal }
  );
  return items.find((item) => item.id === id);
}
export function checkoutHistory(token: string, page: number, signal: AbortSignal) {
  return api(
    z.object({ items: z.array(entry), more: z.boolean() }),
    token,
    `/checkout/results?page=${page}`,
    { signal }
  );
}
export function cancelPayment(token: string, id: string) {
  return api(z.object({ ok: z.literal(true) }), token, `/checkout/${z.uuid().parse(id)}/cancel`, post({}));
}
