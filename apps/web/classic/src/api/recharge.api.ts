import { z } from 'zod';
import { api } from '../../../shop';
import { session } from './orders.api';

const fiat = z.enum(['Stripe', 'Alipay', 'Epay']);
const network = z.enum(['TRC20', 'ERC20', 'BEP20']);
const gateway = { Stripe: '/topups', Alipay: '/alipay', Epay: '/epay' } as const;
const state = z.enum(['paid', 'pending', 'unknown', 'closed', 'expired']);
const receipt = z.object({ id: z.uuid(), cents: z.string().regex(/^\d+$/), state });
const history = z.object({ enabled: z.boolean(), items: z.array(receipt) });
const chain = z.object({
  own: z.boolean(),
  requestId: z.uuid().nullable(),
  id: z.uuid(),
  network,
  address: z.string(),
  contract: z.string(),
  units: z.string().regex(/^\d+$/),
  cents: z.string().regex(/^\d+$/),
  expires: z.string(),
  required: z.number(),
  state: z.enum(['open', 'review', 'paid', 'rejected']),
  reason: z.string().nullable(),
  hash: z.string().nullable(),
});
const chains = z.object({ networks: z.array(z.object({ network })), items: z.array(chain) });
const stripeUrl = z.url().refine((v) => new URL(v).origin === 'https://checkout.stripe.com');
const qr = z
  .url()
  .refine((v) => new URL(v).origin === 'https://qr.alipay.com')
  .nullable();
const epay = z.object({
  action: z
    .url()
    .refine((s) => new URL(s).protocol === 'https:' && new URL(s).pathname === '/api/pay/submit'),
  fields: z.record(z.string(), z.string()),
});
const ok = z.object({ ok: z.literal(true) });
const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const providers = ['Stripe', 'Alipay', 'Epay', 'USDT'] as const;
export type Method = (typeof providers)[number] | z.infer<typeof network>;
export type RechargeInput = { requestId: string; method: Method; cents: string; channel: 'alipay' | 'wxpay' };
export type Receipt = {
  id: string;
  method: Method;
  cents: string;
  state: z.infer<typeof state> | z.infer<typeof chain>['state'];
  qr?: string | null;
  url?: string | null;
  form?: z.infer<typeof epay>;
  chain?: z.infer<typeof chain>;
};
function fromChain(item: z.infer<typeof chain>): Receipt {
  return { id: item.id, method: item.network, cents: item.cents, state: item.state, chain: item };
}

export async function rechargeHistory(signal?: AbortSignal) {
  const token = session();
  const methods: Method[] = [];
  const items: Receipt[] = [];
  const unavailable: string[] = [];
  if (__ACCTHUB_SANDBOX__) {
    const { paid } = await api(z.object({ paid: z.array(z.string()) }), token, '/demo/cashier', { signal });
    for (const method of providers) {
      if (!paid.includes(method)) methods.push(method);
      else items.push({ id: method, method, cents: '2000', state: 'paid' });
    }
    return { methods, items, unavailable };
  }
  for (const method of fiat.options) {
    const result = await api(history, token, gateway[method], { signal }).catch(() => null);
    if (!result) {
      unavailable.push(method);
      continue;
    }
    if (result.enabled) methods.push(method);
    items.push(...result.items.map((r) => ({ ...r, method })));
  }
  const usdt = await api(chains, token, '/usdt', { signal }).catch(() => null);
  if (!usdt) {
    unavailable.push('USDT');
    return { methods, items, unavailable };
  }
  methods.push(...usdt.networks.map((n) => n.network));
  items.push(...usdt.items.filter((i) => i.own).map(fromChain));
  return { methods, items, unavailable };
}

export async function recharge(input: RechargeInput): Promise<Receipt> {
  const token = session();
  const { method, requestId, cents, channel } = input;
  const command = { cents, requestId };
  if (__ACCTHUB_SANDBOX__) {
    if (cents !== '2000') throw new Error('INVALID');
    const data = await api(
      z.object({ paid: z.array(z.string()) }),
      token,
      '/demo/cashier',
      post({ provider: method })
    );
    if (!data.paid.includes(method)) throw new Error('CONFLICT');
    return { id: method, method, cents, state: 'paid' };
  }
  if (method === 'Stripe') {
    const created = await api(z.object({ id: z.uuid(), url: stripeUrl }), token, '/topups', post(command));
    return { ...created, method, cents, state: 'pending' };
  }
  if (method === 'Alipay') {
    const result = await api(z.object({ id: z.uuid(), state, qr }), token, '/alipay', post(command));
    return { ...result, method, cents };
  }
  if (method === 'Epay') {
    const form = await api(epay, token, '/epay', post({ ...command, channel }));
    return { id: z.uuid().parse(form.fields.out_trade_no), method, cents, state: 'pending', form };
  }
  await api(ok, token, '/usdt/quote', post({ ...command, network: network.parse(method) }));
  const data = await api(chains, token, '/usdt');
  const match = data.items.find(
    (r) => r.own && r.requestId === requestId && r.network === method && r.cents === cents
  );
  if (!match) throw new Error('NOT_FOUND');
  return fromChain(match);
}

export async function currentReceipt(item: Receipt, manual = false, signal?: AbortSignal): Promise<Receipt> {
  const token = session();
  if (__ACCTHUB_SANDBOX__) return item;
  if (item.chain) {
    const result = await api(chains, token, '/usdt', { signal });
    const row = result.items.find(
      (r) => r.own && r.id === item.id && r.cents === item.cents && r.network === item.method
    );
    if (!row) throw new Error('NOT_FOUND');
    return fromChain(row);
  }
  const path = gateway[fiat.parse(item.method)];
  if (manual) {
    const result = await api(
      z.object({ state, url: stripeUrl.nullish(), qr: qr.optional() }),
      token,
      `${path}/${z.uuid().parse(item.id)}/check`,
      post({})
    );
    return { ...item, ...result };
  }
  const data = await api(history, token, path, { signal });
  const match = data.items.find((r) => r.id === item.id && r.cents === item.cents);
  if (!match) throw new Error('NOT_FOUND');
  return { ...item, state: match.state };
}

export function chainProof(id: string, hash: string) {
  return api(ok, session(), '/usdt/proof', post({ id: z.uuid().parse(id), hash: hash.trim() }));
}
