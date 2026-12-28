import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
export async function verify(origin, revision) {
  const seed = randomBytes(32).toString('hex');
  const call = async (path, body, token, status = 200) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        'Content-Type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const result = await response.json().catch(() => null);
    assert.equal(response.status, status, `${path} 返回 ${response.status} ${result?.code ?? ''}`);
    return result;
  };
  assert.equal((await call('/readyz')).revision, revision);
  await call('/api/auth/login', {}, null, 403);
  await call('/api/demo/login', { seed, role: 'owner' }, null, 400);
  const login = async (role, key = seed) => (await call('/api/demo/login', { seed: key, role })).token;
  const member = await login('member');
  const { slug, role } = await call('/api/auth/me', null, member);
  assert.equal(role, 'member');
  const state = await call('/api/store', null, member);
  assert.equal(state.balance, '5000');
  assert.equal(state.offers.length, 14);
  const { sku, price } = state.offers.find((item) => item.title === 'Studio');
  const cmd = { sku, expectedCents: price, requestId: randomUUID() };
  const { id } = await call('/api/orders', cmd, member);
  assert.equal((await call('/api/orders', cmd, member)).id, id);
  assert.equal((await call(`/api/orders/request/${cmd.requestId}`, null, member)).order.id, id);
  assert.equal((await call('/api/store', null, member)).balance, '3710');
  await call(`/api/orders/${id}/refund`, {}, member);
  assert.equal((await call('/api/store', null, member)).balance, '5000');
  const next = await call('/api/orders', { ...cmd, requestId: randomUUID() }, member);
  await call(`/api/orders/${next.id}/claim`, {}, member);
  assert.equal((await call(`/api/orders/${next.id}`, null, member)).state, 'claimed');
  const overview = await call('/api/finance/overview', null, member);
  assert.equal(overview.wallet, '3710');
  assert.equal(overview.counts.total, 2);
  assert.equal(overview.counts.open, 0);
  assert.equal(overview.orders.length, 2);
  await call('/api/topups', {}, member, 403);
  const cashier = '/api/demo/cashier';
  const { code } = await call(cashier, null, member);
  assert.match(code, /^[A-F0-9]{36}$/);
  await call(cashier, { provider: 'Stripe', cents: '99999' }, member, 400);
  for (const provider of ['Stripe', 'Alipay', 'Epay', 'USDT']) {
    const receipt = await call(cashier, { provider }, member);
    assert.ok(receipt.paid.includes(provider));
  }
  await call(cashier, { provider: 'USDT' }, member);
  await call('/api/redeem', { code }, member);
  await call('/api/redeem', { code }, member);
  assert.equal((await call(cashier, null, member)).code, null);
  assert.equal((await call('/api/store', null, member)).balance, '12710');
  const admin = await login('admin');
  await call('/api/manage/sales', null, member, 403);
  const filter = `/api/manage/sales?q=${next.id}&provider=balance&state=claimed`;
  const sales = await call(filter, null, admin);
  assert.equal(sales.total, 1);
  assert.equal(sales.items[0].id, next.id);
  assert.equal(sales.items[0].price, '1290');
  assert.match(sales.items[0].customer, /\*\*\*@/);
  assert.equal((await call(filter, null, await login('admin', randomBytes(32).toString('hex')))).total, 0);
  const ticket = await call(
    '/api/support/tickets',
    { topic: 'other', subject: '商品咨询', body: '详情'.repeat(750) },
    member
  );
  const thread = `/api/support/tickets/${ticket.id}`;
  await call(thread, { revision: 1, action: 'message', body: '已回复' }, admin);
  await call(thread, { revision: 1, action: 'close' }, member, 409);
  await call(thread, { revision: 2, action: 'close' }, member);
  const agents = await call('/api/manage/distribution', null, admin);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].revenue, '0');
  await call('/api/manage/distribution', null, member, 403);
  const info = await call('/api/auth/me', null, admin);
  assert.equal(info.slug, slug);
  assert.equal(info.role, 'admin');
  const agent = await login('agent');
  assert.equal((await call('/api/auth/me', null, agent)).role, 'agent');
  const groups = (await call('/api/groups', null, member)).items;
  const group = groups.find((g) => g.price === '590');
  assert.ok(group);
  assert.ok(groups.some((g) => g.price === '1990'));
  const join = `/api/groups/${group.id}/join`;
  await call(join, { expectedCents: '590' }, member);
  await call(join, { expectedCents: '590' }, agent);
  assert.deepEqual(
    (await call('/api/groups', null, member)).items.map((g) => g.price),
    ['1990']
  );
  const [bundle] = (await call('/api/bundles', null, member)).items;
  await call(`/api/bundles/${bundle.sku}/buy`, { requestId: randomUUID(), expectedCents: '1590' }, member);
  const [rule] = (await call('/api/pricing', null, member)).items;
  await call(
    '/api/pricing/checkout',
    { requestId: randomUUID(), rule: rule.id, quantity: 1, expectedCents: '490' },
    member
  );
  assert.equal((await call('/api/store', null, member)).balance, '10040');
  console.log('四渠道模拟充值、兑换重放、双人团、套餐、秒杀和余额核对通过');
  const isolated = await login('member', randomBytes(32).toString('hex'));
  assert.notEqual((await call('/api/auth/me', null, isolated)).slug, slug);
  await call(`/api/orders/${id}`, null, isolated, 404);
  assert.equal((await call(`/api/orders/request/${cmd.requestId}`, null, isolated)).order, null);
  const held = await call('/api/checkout', { ...cmd, requestId: randomUUID() }, member);
  const payment = await call(
    `/api/checkout/${held.requestId}/payments`,
    { provider: 'alipay', cents: price },
    member
  );
  const demoPay = `/api/demo/pay/${payment.requestId}`;
  await call(demoPay, {}, isolated, 404);
  await call(demoPay, {}, member);
  await call(demoPay, {}, member);
  const applied = await call(`/api/checkout/intents/${payment.requestId}`, null, member);
  assert.equal(applied.state, 'applied');
  assert.equal((await call('/api/store', null, member)).balance, '10040');
  assert.equal((await call(`/api/orders/${applied.orderId}`, null, member)).sku, sku);
  await call('/api/auth/logout', {}, member);
  await call('/api/auth/me', null, member, 401);
  console.log('演示登录、三角色、跨店隔离、模拟购买、重复请求、退款、领取与退出通过');
}
