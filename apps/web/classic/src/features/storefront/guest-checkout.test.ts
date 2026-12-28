import { afterEach, expect, it, vi } from 'vitest';
import { inspectPayment, resumeCheckout } from '../../api/direct-payment';
import { guestCheckout, guestReceipts, saveGuestReceipt } from '../../api/guest-checkout';
import { chainProof } from '../../api/recharge.api';

vi.mock('../../api/platform', () => ({ shop: async () => 'main' }));
vi.mock('../../api/orders.api', () => ({
  session: () => {
    throw new Error('游客不能读取会员会话');
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
});
function browser() {
  let storage = '';
  vi.stubGlobal('localStorage', {
    getItem: () => storage,
    setItem: (_key: string, data: string) => {
      storage = data;
    },
  });
  return () => storage;
}
const input = () => ({
  secret: crypto.randomUUID(),
  command: {
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    expectedCents: '1200',
    coupon: 'OFFER',
    form: { revision: 1, values: ['备注原文'] },
  },
  method: 'stripe',
  email: 'Guest@example.org',
  password: 'test-only-guest-passphrase',
});

it('游客收银不使用会员会话，不将查单口令、表单答案或渠道地址写入浏览器', async () => {
  const read = browser();
  const params = input();
  const { secret, command } = params;
  const paymentId = crypto.randomUUID(),
    receiptId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  const hold = {
    ...command,
    title: '商品',
    kind: 'license',
    discount: '100',
    promoCents: null,
    retail: null,
    expiresAt,
    secondsLeft: 600,
    instant: false,
    warrantyDays: 0,
  };
  const intent = {
    id: paymentId,
    provider: 'stripe',
    method: '',
    checkoutId: command.requestId,
    cents: '1200',
    expires: expiresAt,
    paidAt: null,
    orderId: null,
    state: 'pending',
    checkout: 'pending',
  };
  const request = { requestId: paymentId, cents: '1200' };
  const provider = { id: receiptId, url: 'https://checkout.stripe.com/example' };
  const responses: unknown[] = [
    { token: secret },
    hold,
    request,
    provider,
    hold,
    { items: [{ payments: [intent] }] },
    request,
    provider,
    intent,
    { state: 'pending' },
    intent,
    { ok: true },
  ];
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (path: string, opts: RequestInit) => {
    const token = new Headers(opts.headers).get('Authorization');
    calls.push(`${opts.method ?? 'GET'} ${path}`);
    if (path === '/api/guest/start') {
      expect(token).toBeNull();
      expect(JSON.parse(String(opts.body))).toEqual({
        email: 'guest@example.org',
        password: params.password,
        secret,
        sku: command.sku,
        slug: 'main',
      });
    } else expect(token).toBe(`Bearer ${secret}`);
    if (path === '/api/checkout' && opts.method === 'POST') {
      expect(guestReceipts()[0]?.token).toBe(secret);
      expect(JSON.parse(String(opts.body))).toEqual(command);
    }
    return Response.json(responses.shift());
  });
  await guestCheckout(params);
  expect(guestReceipts()[0]?.payment_intent?.receiptId).toBe(receiptId);
  for (const sensitive of [params.password, command.form.values[0], provider.url])
    expect(read()).not.toContain(sensitive);
  const reopened = await resumeCheckout(secret, command.requestId);
  expect(reopened?.payment_intent.intent_no).toBe(paymentId);
  expect(calls.filter((path) => path === 'POST /api/checkout')).toHaveLength(1);
  await inspectPayment(secret, paymentId, receiptId);
  await chainProof(receiptId, '01'.repeat(32), secret);
  expect(calls).toContain(`POST /api/topups/${receiptId}/check`);
  expect(calls.at(-1)).toBe('POST /api/usdt/proof');
  expect(responses).toEqual([]);
});

it('游客不能使用余额，凭据错配或存储受限时不得发起支付', async () => {
  const params = input();
  const send = vi.fn(async () => Response.json({ token: crypto.randomUUID() }));
  vi.stubGlobal('fetch', send);
  await expect(guestCheckout({ ...params, method: 'balance' })).rejects.toThrow('FORBIDDEN');
  expect(send).not.toHaveBeenCalled();
  await expect(guestCheckout(params)).rejects.toThrow('CONFLICT');
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {
      throw new Error('disabled');
    },
  });
  send.mockResolvedValue(Response.json({ token: params.secret }));
  await expect(guestCheckout(params)).rejects.toThrow('STORAGE');
  expect(send).toHaveBeenCalledTimes(2);
});

it('查单记录仅保留最近 30 笔，忽略本地篡改的支付链接', () => {
  const read = browser();
  const entries = Array.from({ length: 31 }, () => ({
    slug: 'main',
    sku: crypto.randomUUID(),
    email: 'guest@example.org',
    token: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
  }));
  for (const entry of entries) saveGuestReceipt(entry);
  saveGuestReceipt(entries[2]);
  const rows = guestReceipts();
  expect(rows).toHaveLength(30);
  expect(rows[0].token).toBe(entries[2].token);
  expect(rows.some((r) => r.token === entries[0].token)).toBe(false);
  const injected = JSON.parse(read()) as Array<Record<string, unknown>>;
  injected[0].payment_intent = { pay_url: 'https://example.org/' };
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(injected) });
  expect(guestReceipts()[0].payment_intent).toBeUndefined();
});
