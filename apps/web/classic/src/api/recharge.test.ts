import { afterEach, expect, it, vi } from 'vitest';
import { inspectPayment, resumeCheckout, startCheckout } from './direct-payment';
import { currentReceipt, type RechargeInput, recharge, rechargeHistory } from './recharge.api';

vi.mock('./orders.api', () => ({ session: () => 'test' }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const create = (method: RechargeInput['method']): RechargeInput => ({
  method,
  cents: '2000',
  requestId: crypto.randomUUID(),
  channel: 'alipay',
});
const endpoint = (responses: unknown[]) => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    const body = responses.shift();
    if (!body) throw new Error('没有对应的测试响应');
    return Response.json(body);
  });
  return calls;
};

it('充值仅识别当前订单和金额的支付结果，未知状态不可视为到账', async () => {
  const id = crypto.randomUUID();
  const calls = endpoint([
    { id, url: 'https://checkout.stripe.com/pay' },
    {
      enabled: true,
      items: [
        { id: crypto.randomUUID(), cents: '2000', state: 'paid' },
        { id, cents: '2000', state: 'unknown' },
      ],
    },
    { enabled: true, items: [{ id, cents: '1000', state: 'paid' }] },
    { state: 'paid' },
  ]);
  const item = await recharge(create('Stripe'));
  expect(item.state).toBe('pending');
  expect((await currentReceipt(item)).state).toBe('unknown');
  await expect(currentReceipt(item)).rejects.toThrow('NOT_FOUND');
  expect((await currentReceipt(item, true)).state).toBe('paid');
  expect(calls.at(-1)).toBe(`/api/topups/${id}/check`);
});

it('支付单按实际渠道创建，单渠道不可用不影响其他渠道', async () => {
  const id = crypto.randomUUID();
  endpoint([
    null,
    { enabled: true, items: [] },
    { enabled: true, items: [] },
    { networks: [{ network: 'TRC20' }], items: [] },
    { action: 'https://example.org/api/pay/submit', fields: { out_trade_no: id } },
    { id, state: 'pending', qr: 'https://qr.alipay.com/pay' },
  ]);
  expect(await rechargeHistory()).toMatchObject({
    methods: ['Alipay', 'Epay', 'TRC20'],
    unavailable: ['Stripe'],
  });
  expect(await recharge(create('Epay'))).toMatchObject({ id, state: 'pending' });
  expect(await recharge(create('Alipay'))).toMatchObject({ id, qr: 'https://qr.alipay.com/pay' });
});

it('链上同金额订单按本人、网络、请求标识绑定精确尾数', async () => {
  const input = create('TRC20');
  const own = {
    id: crypto.randomUUID(),
    own: true,
    requestId: input.requestId,
    network: 'TRC20',
    address: 'test',
    contract: 'test',
    units: '27395',
    cents: '2000',
    expires: '2030-01-01',
    required: 12,
    state: 'open',
    reason: null,
    hash: null,
  };
  const calls = endpoint([
    { ok: true },
    {
      networks: [],
      items: [{ ...own, id: crypto.randomUUID(), requestId: crypto.randomUUID(), units: '27396' }, own],
    },
  ]);
  expect(await recharge(input)).toMatchObject({ id: own.id, chain: { units: own.units } });
  expect(calls).toEqual(['/api/usdt/quote', '/api/usdt']);
});

it('混合支付区分成交额与渠道金额，刷新只恢复原来的补差请求', async () => {
  const command = {
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    expectedCents: '1000',
    promoCents: '100',
  };
  const held = {
    ...command,
    kind: 'card',
    title: '数字授权',
    retail: null,
    discount: '0',
    coupon: null,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    secondsLeft: 60,
    instant: false,
    warrantyDays: 0,
  };
  const intent = { requestId: crypto.randomUUID(), cents: '600' };
  const receipt = { id: crypto.randomUUID(), url: 'https://checkout.stripe.com/pay' };
  const calls = endpoint([
    held,
    intent,
    receipt,
    { ...held, walletHeld: '300' },
    { items: [{ payments: [{ provider: 'stripe', method: '', state: 'pending', cents: '600' }] }] },
    intent,
    receipt,
  ]);
  await expect(startCheckout('test', command, 'stripe', '401')).rejects.toThrow('INVALID');
  const first = await startCheckout('test', command, 'stripe', '300');
  expect(first.order.total_amount).toBe(10);
  expect(first.payment_intent.amount_cny).toBe(6);
  const resumed = await resumeCheckout('test', command.requestId);
  expect(resumed?.payment_intent).toEqual(first.payment_intent);
  expect(calls.filter((v) => v.endsWith('/payments'))).toHaveLength(2);
});
it('商品直接支付先锁价，核单后按支付分配结果区分履约与待退款', async () => {
  const sku = crypto.randomUUID(),
    id = crypto.randomUUID(),
    requestId = crypto.randomUUID(),
    receipt = crypto.randomUUID(),
    orderId = crypto.randomUUID();
  const expires = new Date(Date.now() + 60000).toISOString();
  const row = {
    id,
    checkoutId: requestId,
    provider: 'stripe',
    method: '',
    cents: '500',
    state: 'pending',
    checkout: 'pending',
    expires,
    paidAt: null,
    orderId: null,
  };
  const command = { sku, requestId, expectedCents: '500' };
  const calls = endpoint([
    {
      ...command,
      kind: 'card',
      title: '测试',
      promoCents: null,
      retail: null,
      discount: '0',
      coupon: null,
      expiresAt: expires,
      secondsLeft: 60,
      instant: false,
      warrantyDays: 0,
    },
    { requestId: id, cents: '500' },
    { id: receipt, url: 'https://checkout.stripe.com/pay' },
    row,
    { state: 'paid' },
    { ...row, state: 'applied', checkout: 'paid', orderId },
    { ...row, state: 'unallocated', checkout: 'expired' },
    { ...row, state: 'applied', checkout: 'paid', id: crypto.randomUUID(), orderId },
  ]);
  const result = await startCheckout('test', command, 'stripe');
  expect(result.payment_intent).toMatchObject({ intent_no: id, receiptId: receipt, status: 'pending' });
  expect(await inspectPayment('test', id, receipt)).toMatchObject({
    intent: { status: 'paid', fulfill_status: 'done' },
    orderId,
  });
  expect(calls).toEqual([
    '/api/checkout',
    `/api/checkout/${requestId}/payments`,
    '/api/topups',
    `/api/checkout/intents/${id}`,
    `/api/topups/${receipt}/check`,
    `/api/checkout/intents/${id}`,
  ]);
  expect(await inspectPayment('test', id)).toMatchObject({
    intent: { status: 'paid', fulfill_status: 'failed' },
    orderId: null,
  });
  await expect(inspectPayment('test', id)).rejects.toThrow('CONFLICT');
});

it('平台代收不得切换其他渠道，锁价与恢复时核对原支付主体', async () => {
  const command = {
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    collector: crypto.randomUUID(),
    expectedCents: '600',
  };
  const held = {
    ...command,
    kind: 'license',
    title: '授权',
    promoCents: null,
    retail: null,
    discount: '0',
    coupon: null,
    expiresAt: new Date().toISOString(),
    secondsLeft: 120,
    instant: true,
    warrantyDays: 0,
  };
  const calls = endpoint([
    { ...held, collector: null },
    held,
    { items: [{ payments: [{ provider: 'stripe', method: '', state: 'pending', cents: '500' }] }] },
  ]);
  await expect(startCheckout('test', command, 'stripe')).rejects.toThrow('FORBIDDEN');
  await expect(startCheckout('test', command, 'alipay')).rejects.toThrow('CONFLICT');
  await expect(resumeCheckout('test', command.requestId)).rejects.toThrow('CONFLICT');
  expect(calls).toEqual(['/api/checkout', '/api/checkout', `/api/checkout/results?id=${command.requestId}`]);
});
