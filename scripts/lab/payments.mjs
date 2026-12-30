import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from 'node:crypto';

import { configurePayout, exercisePayout, gateway, host } from './payments-payout.mjs';
export const hosts = ['api.stripe.com', 'openapi.alipay.com', 'epay.lab.test', host];
const store = 'https://main.test',
  epay = 'https://epay.lab.test';
const app = '2026000000001111',
  seller = '2088000000002222',
  pid = '89231';
const merchants = { stripe: 'acct_Lab01', alipay: 'a-lab', epay: 'e-lab' };
const providers = Object.keys(merchants);
const nonce = () => randomBytes(24).toString('hex');
function keys() {
  const pair = () =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { format: 'pem', type: 'spki' },
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    });
  const client = pair(),
    platform = pair();
  return {
    client: { privateKey: client.privateKey, publicKey: platform.publicKey },
    platform: { privateKey: platform.privateKey, publicKey: client.publicKey },
  };
}
export async function configure({ tenant, db, sql }) {
  const payout = await configurePayout({ tenant, db, sql });
  const alipay = keys(),
    easy = keys();
  const stripe = { secretKey: `sk_test_${nonce()}`, webhookSecret: `whsec_${nonce()}` };
  return {
    env: {
      PAYOUT_GATEWAYS: JSON.stringify([payout]),
      STRIPE_MERCHANTS: JSON.stringify([{ tenant, merchant: merchants.stripe, origin: store, ...stripe }]),
      ALIPAY_MERCHANTS: JSON.stringify([
        { tenant, merchant: merchants.alipay, store, app, seller, ...alipay.client },
      ]),
      EPAY_MERCHANTS: JSON.stringify([
        { tenant, merchant: merchants.epay, store, origin: epay, pid, ...easy.client },
      ]),
    },
    config: { tenant, payout, stripe, alipay: alipay.platform, epay: easy.platform, control: nonce() },
  };
}

const signature = (value, key) => sign('RSA-SHA256', Buffer.from(value), key).toString('base64');
const canonical = (values) =>
  Object.keys(values)
    .filter((k) => !['sign', 'sign_type'].includes(k) && values[k] !== '')
    .sort()
    .map((k) => `${k}=${values[k]}`)
    .join('&');
const seconds = () => Math.floor(Date.now() / 1000);
function signed(fields, key, alipay = false) {
  const data = alipay
    ? { ...fields, sign_type: 'RSA2' }
    : { ...fields, pid, sign_type: 'RSA', timestamp: String(seconds()) };
  return { ...data, sign: signature(canonical(data), key) };
}

// 渠道只记录收到的协议报文，无法读数据库。驱动程序独立控制付款及退款结果。
const orders = new Map();
function open(provider, id, fields) {
  assert.ok(id);
  const row = { provider, id, fields, refunds: 0, mode: 'pending', queries: 0 };
  assert(!orders.has(id));
  orders.set(id, row);
  return row;
}
function find(provider, where) {
  const row = Array.from(orders.values()).find((r) => r.provider === provider && where(r));
  assert(row, `${provider} 缺少对应交易`);
  return row;
}
function reserve(row, refund) {
  row.refunds++;
  assert.equal(row.refunds, 1);
  row.refund = refund;
}
function status(row) {
  const paid = row.mode !== 'pending';
  const mismatch = row.mode === 'mismatch';
  switch (row.provider) {
    case 'stripe':
      return {
        ...row.fields,
        amount_total: mismatch ? 1 : row.fields.amount_total,
        ...(paid
          ? { status: 'complete', payment_status: 'paid', payment_intent: `pi_${row.id}`, url: null }
          : {}),
      };
    case 'alipay':
      return {
        ...row.fields,
        total_amount: mismatch ? '0.01' : row.fields.total_amount,
        trade_status: paid ? 'TRADE_SUCCESS' : 'WAIT_BUYER_PAY',
      };
    default:
      return {
        ...row.fields,
        money: mismatch ? '0.01' : row.fields.money,
        code: '0',
        status: paid ? '1' : '0',
      };
  }
}
function stripe(req, url, form, c) {
  assert(req.headers.get('authorization') === `Bearer ${c.secretKey}`, 'Stripe 商户不符');
  const root = '/v1/checkout/sessions',
    path = url.pathname;
  if (req.method === 'GET' && path === '/v1/account') return { id: merchants.stripe, object: 'account' };
  const metadata = Object.fromEntries(
    ['merchant', 'tenant', 'buyer', 'topup'].map((k) => [k, form[`metadata[${k}]`]])
  );
  if (req.method === 'POST' && path === root) {
    const id = form.client_reference_id;
    assert.equal(req.headers.get('idempotency-key'), `accthub-topup-${id}`);
    assert.equal(form['line_items[0][price_data][currency]'], 'cny');
    assert.equal(form['line_items[0][quantity]'], '1');
    assert.equal(form.success_url, `${store}/?topup=${id}`);
    assert.equal(metadata.topup, id);
    assert.equal(metadata.merchant, merchants.stripe);
    const row = open('stripe', id, {
      object: 'checkout.session',
      id: `cs_test_${id}`,
      client_reference_id: id,
      mode: 'payment',
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      currency: 'cny',
      amount_total: Number(form['line_items[0][price_data][unit_amount]']),
      payment_intent: null,
      metadata,
      url: `https://checkout.stripe.com/c/pay/${id}`,
    });
    return row.fields;
  }
  if (req.method === 'GET' && path.startsWith(`${root}/`)) {
    const row = find('stripe', (r) => r.fields.id === path.split('/').at(-1));
    row.queries++;
    return status(row);
  }
  if (req.method === 'POST' && path === '/v1/refunds') {
    const row = find('stripe', (r) => r.id === metadata.topup);
    assert.equal(req.headers.get('idempotency-key'), `accthub-return-${row.id}`);
    assert.deepEqual(metadata, row.fields.metadata);
    assert.equal(form.payment_intent, status(row).payment_intent);
    assert.equal(Number(form.amount), row.fields.amount_total);
    reserve(row, {
      id: `re_${row.id}`,
      object: 'refund',
      payment_intent: form.payment_intent,
      amount: Number(form.amount),
      currency: 'cny',
      metadata,
      status: 'pending',
    });
    // 模拟渠道已收单但响应丢失，按原支付单查回，不再次提交。
    return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
  }
  if (req.method === 'GET' && path.startsWith('/v1/refunds')) {
    const list = path === '/v1/refunds';
    const row = find(
      'stripe',
      (r) =>
        r.refund &&
        (list
          ? r.refund.payment_intent === url.searchParams.get('payment_intent')
          : r.refund.id === path.split('/').at(-1))
    );
    const receipt = { ...row.refund, status: row.mode === 'refunded' ? 'succeeded' : 'pending' };
    return list ? { object: 'list', data: [receipt], has_more: false } : receipt;
  }
  throw new Error(`意外的 Stripe 请求 ${path}`);
}
function alipay(req, url, raw, c) {
  const path = url.pathname;
  const auth = req.headers
    .get('authorization')
    ?.match(/^ALIPAY-SHA256withRSA (app_id=\d+,nonce=[\w-]+,timestamp=\d+),sign=(.+)$/);
  assert(auth?.[1].startsWith(`app_id=${app},`));
  assert(
    verify(
      'RSA-SHA256',
      Buffer.from([auth[1], 'POST', path, raw, ''].join('\n')),
      c.publicKey,
      Buffer.from(auth[2], 'base64')
    )
  );
  const form = JSON.parse(raw),
    id = form.out_trade_no;
  let data;
  switch (path) {
    case '/v3/alipay/trade/precreate':
      assert.equal(form.seller_id, seller);
      assert.equal(form.notify_url, `${store}/api/webhooks/alipay/${merchants.alipay}`);
      open('alipay', id, {
        app_id: app,
        seller_id: seller,
        out_trade_no: id,
        total_amount: form.total_amount,
        trade_no: `202600000000${Date.now()}`,
        trans_currency: 'CNY',
      });
      data = { out_trade_no: id, qr_code: `https://qr.alipay.com/${id}` };
      break;
    case '/v3/alipay/trade/query': {
      const row = find('alipay', (r) => r.id === id);
      row.queries++;
      data = status(row);
      break;
    }
    case '/v3/alipay/trade/refund': {
      const row = find('alipay', (r) => r.id === id);
      assert.equal(form.trade_no, row.fields.trade_no);
      assert.equal(form.refund_amount, row.fields.total_amount);
      reserve(row, form);
      data = { trade_no: form.trade_no, out_trade_no: id, refund_fee: form.refund_amount, fund_change: 'Y' };
      break;
    }
    case '/v3/alipay/trade/fastpay/refund/query': {
      const row = find('alipay', (r) => r.id === id && r.refund?.out_request_no === form.out_request_no);
      assert.equal(form.trade_no, row.fields.trade_no);
      data = {
        ...row.refund,
        refund_status: 'REFUND_SUCCESS',
        refund_amount: row.mode === 'refunded' ? row.refund.refund_amount : '0.01',
      };
      break;
    }
    default:
      throw new Error(`意外的支付宝请求 ${path}`);
  }
  const text = JSON.stringify(data),
    now = String(Date.now()),
    salt = randomUUID();
  return new Response(text, {
    headers: {
      'content-type': 'application/json',
      'alipay-timestamp': now,
      'alipay-nonce': salt,
      'alipay-signature': signature([now, salt, text, ''].join('\n'), c.privateKey),
    },
  });
}
function easy(path, form, c) {
  assert.equal(form.pid, pid);
  assert.equal(form.sign_type, 'RSA');
  assert(Math.abs(Number(form.timestamp) - seconds()) < 300);
  assert(verify('RSA-SHA256', Buffer.from(canonical(form)), c.publicKey, Buffer.from(form.sign, 'base64')));
  switch (path) {
    case '/api/pay/submit':
      assert.equal(form.notify_url, `${store}/api/webhooks/epay/${merchants.epay}`);
      assert.equal(form.return_url, `${form.notify_url}/return`);
      assert.equal(form.param, 'CNY');
      open('epay', form.out_trade_no, {
        pid,
        type: form.type,
        param: form.param,
        out_trade_no: form.out_trade_no,
        trade_no: `e_${randomUUID()}`,
        money: form.money,
      });
      return { code: '0' };
    case '/api/pay/query': {
      const row = find('epay', (r) => r.id === form.out_trade_no);
      row.queries++;
      return signed(status(row), c.privateKey);
    }
    case '/api/pay/refund': {
      const row = find('epay', (r) => r.fields.trade_no === form.trade_no);
      assert.equal(form.money, row.fields.money);
      reserve(row, {
        out_refund_no: form.out_refund_no,
        trade_no: form.trade_no,
        out_trade_no: row.id,
        refund_no: `e_${randomUUID()}`,
        money: form.money,
      });
      return signed({ code: '0', ...row.refund }, c.privateKey);
    }
    case '/api/pay/refundquery': {
      const row = find('epay', (r) => r.refund?.out_refund_no === form.out_refund_no);
      const result = signed({ ...row.refund, status: '1', code: '0' }, c.privateKey);
      if (row.mode !== 'refunded') result.sign = 'invalid';
      return result;
    }
    default:
      throw new Error(`意外的易支付请求 ${path}`);
  }
}
export async function handle(request, config) {
  const url = new URL(request.url);
  if (url.hostname === host) return gateway(request, config);
  const raw = await request.text();
  if (url.origin === epay && url.pathname === '/lab/state') {
    assert(request.headers.get('authorization') === `Bearer ${config.control}`);
    const { provider, id, mode } = JSON.parse(raw);
    const row = find(provider, (r) => r.id === id);
    if (mode) row.mode = mode;
    return Response.json({ receipt: status(row), refunds: row.refunds, queries: row.queries });
  }
  const form = Object.fromEntries(new URLSearchParams(raw));
  if (url.hostname === hosts[0]) {
    const result = stripe(request, url, form, config.stripe);
    return result instanceof Response ? result : Response.json(result);
  }
  assert.equal(request.method, 'POST');
  if (url.hostname === hosts[1]) return alipay(request, url, raw, config.alipay);
  assert.equal(url.origin, epay);
  return Response.json(easy(url.pathname, form, config.epay));
}
async function notify(provider, receipt, config, bad = false) {
  const path = `${store}/api/webhooks/${provider}/${merchants[provider]}`;
  const options = { redirect: 'error', signal: AbortSignal.timeout(15000) };
  if (provider === 'stripe') {
    const body = JSON.stringify({
      id: `evt_${receipt.id}`,
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      data: { object: receipt },
    });
    const t = seconds();
    const digest = createHmac('sha256', config.stripe.webhookSecret).update(`${t}.${body}`).digest('hex');
    return fetch(path, {
      ...options,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${t},v1=${bad ? 'invalid' : digest}`,
      },
      body,
    });
  }
  const data =
    provider === 'epay'
      ? signed({ ...receipt, trade_status: 'TRADE_SUCCESS' }, config.epay.privateKey)
      : signed(receipt, config.alipay.privateKey, true);
  if (bad) data.sign = 'invalid';
  const body = new URLSearchParams(data);
  return provider === 'epay'
    ? fetch(`${path}?${body}`, options)
    : fetch(path, { ...options, method: 'POST', body });
}
async function json(path, body, expected = 200, token) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  const data = await res.json();
  assert.equal(res.status, expected, `${path} ${res.status} ${data.code ?? ''}`);
  return data;
}
export async function exercise({ tenant, db, sql, config, call, origin }) {
  assert.equal(origin, store);
  assert.equal(tenant, config.tenant);
  const [{ slug }] = await sql`SELECT slug FROM tenants WHERE tenant=${tenant}`;
  const { token } = await json(`${store}/api/auth/register`, {
    email: 'customer@example.org',
    slug,
    password: nonce(),
  });
  assert(token);
  const member = (path, body, expected) => json(store + path, body, expected, token);
  const wallet = async () => BigInt((await member('/api/store')).balance);
  const { sku } = await call('/api/offers', {
    title: '混合支付验证',
    price: '1391',
    cost: '300',
    available: 1,
    published: true,
  });
  await member('/api/redeem', await call('/api/vouchers', { cents: '100' }).then(({ code }) => ({ code })));
  const before = await wallet();
  assert.equal(before, 100n);
  for (const provider of providers) {
    const amount = '1291',
      route = provider === 'stripe' ? '/api/topups' : `/api/${provider}`;
    const checkout = await member('/api/checkout', { sku, requestId: randomUUID(), expectedCents: '1391' });
    const ticket = await member(`/api/checkout/${checkout.requestId}/payments`, {
      provider,
      cents: amount,
      ...(provider === 'epay' ? { method: 'wxpay' } : {}),
    });
    const command = {
      requestId: ticket.requestId,
      cents: amount,
      ...(provider === 'epay' ? { channel: 'wxpay' } : {}),
    };
    const result = await member(route, command);
    if (provider === 'epay') {
      assert.equal(result.action, `${epay}/api/pay/submit`);
      const response = await fetch(result.action, {
        method: 'POST',
        body: new URLSearchParams(result.fields),
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      });
      assert.equal((await response.json()).code, '0');
    }
    if (provider === 'stripe') assert.equal(new URL(result.url).origin, 'https://checkout.stripe.com');
    if (provider === 'alipay') assert.equal(new URL(result.qr).origin, 'https://qr.alipay.com');
    await member(route, { ...command, cents: '1292' }, 409);
    const { items } = await member(route);
    assert.equal(items.length, 1);
    const [{ id }] = items;
    const state = (mode) => json(`${epay}/lab/state`, { provider, id, mode }, 200, config.control);
    const check = `${route}/${id}/check`;
    assert.equal((await member(check, {})).state, 'pending');
    await call(check, {}, 404);
    const mismatch = await state('mismatch');
    await member(check, {}, 409);
    const wrong = await notify(provider, mismatch.receipt, config);
    assert.equal(wrong.status, provider === 'stripe' ? 409 : 400);
    await wrong.text();
    const { receipt } = await state('paid');
    const bad = await notify(provider, receipt, config, true);
    assert.equal(bad.status, 400);
    await bad.text();
    const pendingStore = await member('/api/store');
    assert.equal(pendingStore.checkout.requestId, checkout.requestId);
    assert.equal(pendingStore.checkout.walletHeld, before.toString());
    assert.equal(await wallet(), 0n);
    // 通知重投与用户查单相撞只能入账一次。
    const send = async () => {
      const response = await notify(provider, receipt, config);
      assert.equal(response.status, 200, `${provider} 支付通知失败`);
      const body = await response.text();
      if (provider !== 'stripe') assert.equal(body, 'success');
    };
    await Promise.all([send(), send(), member(check, {})]);
    assert.equal(await wallet(), 0n);
    const snapshot = await member('/api/store');
    assert.equal(snapshot.checkout, null);
    const reserved = snapshot.orders.filter((r) => r.sku === sku && r.state === 'reserved');
    assert.equal(reserved.length, 1);
    assert.deepEqual(reserved[0].external, { provider, cents: amount });
    assert.equal((await member(check, {})).state, 'paid');
    const refund = (action) => `/api/returns/${id}/${action}?provider=${provider}`;
    const reason = { reason: '隔离验证' };
    await member(refund('start'), reason, 403);
    await call(refund('start'), reason, 409);
    await member(`/api/orders/${reserved[0].id}/refund`, {});
    assert.equal(await wallet(), before);
    const routeStatus = async () =>
      (await member('/api/refunds')).find((r) => r.payment === ticket.requestId)?.status;
    assert.equal(await routeStatus(), 'waiting');
    const pending = provider === 'stripe' ? 'pending' : 'unknown';
    assert.equal((await call(refund('start'), reason)).state, pending);
    assert.equal(await wallet(), before);
    const starts = await Promise.all([call(refund('start'), reason), call(refund('check'), {})]);
    for (const r of starts) assert.equal(r.state, pending);
    const held = await state();
    assert.equal(held.refunds, 1);
    assert(held.queries >= 2);
    const [hold] =
      await sql`SELECT sum(cents)::text AS amount FROM ledger_entries WHERE tenant=${tenant} AND credit=${`${provider}_refund_pending`}`;
    assert.equal(hold.amount, amount);
    const [early] =
      await sql`SELECT count(*)::int AS count FROM ledger_entries WHERE tenant=${tenant} AND debit=${`${provider}_refund_pending`}`;
    assert.equal(early.count, 0);
    await state('refunded');
    const final = await Promise.all([call(refund('check'), {}), call(refund('check'), {})]);
    for (const r of final) assert.equal(r.state, 'succeeded');
    assert.equal((await call(refund('start'), reason)).state, 'succeeded');
    await send();
    assert.equal(await wallet(), before);
    assert.equal((await state()).refunds, 1);
    const { items: returns } = await call(`/api/returns?provider=${provider}&id=${id}`);
    assert.equal(returns.length, 1);
    assert.equal(returns[0].state, 'succeeded');
    assert(returns[0].receipt);
    const [posted] =
      await sql`SELECT sum(cents)::text AS amount FROM ledger_entries WHERE tenant=${tenant} AND debit=${`${provider}_refund_pending`} AND credit=${`${provider}_clearance`}`;
    assert.equal(posted.amount, amount);
    assert.equal(await routeStatus(), 'returned');
    await member(`/api/refunds/${ticket.requestId}/wallet`, {}, 409);
    console.log(`${provider} 混合支付、签名、查单、并发通知及原路退款核对通过`);
  }
  await exercisePayout({ tenant, db, sql, config, call, origin, member, json });
}
