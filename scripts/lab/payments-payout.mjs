import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

export const host = 'payout.lab.test';
const url = `https://${host}`;
const email = 'settlement-agent@example.org';
export async function configurePayout({ tenant, db, sql }) {
  const { authenticate } = await import('../../packages/identity/index.ts');
  const [{ slug }] = await sql`SELECT slug FROM tenants WHERE tenant=${tenant}`;
  const agent = await authenticate(db, { slug, email, password: randomUUID() }, true);
  assert(agent);
  const [{ buyer }] = await sql`SELECT buyer FROM accounts WHERE tenant=${tenant} AND email=${email}`;
  return {
    tenant,
    url,
    merchant: 'seller_1',
    token: randomUUID(),
    beneficiaries: [{ buyer, recipient: `verified_${randomUUID()}` }],
  };
}
const orders = new Map();
export async function gateway(request, config) {
  const { pathname } = new URL(request.url);
  const { merchant, tenant, beneficiaries, token } = config.payout;
  const [{ recipient }] = beneficiaries;
  if (pathname === '/lab/check') {
    assert(request.headers.get('authorization') === `Bearer ${config.control}`);
    const { id, confirm } = await request.json();
    const order = orders.get(id);
    if (confirm) {
      assert(order.queriedBeforeResponse, '首次查单须早于超时提交响应');
      order.verified = true;
    }
    return Response.json({ sends: order?.sends ?? 0, reads: order?.reads ?? 0 });
  }
  assert(request.headers.get('authorization') === `Bearer ${token}`);
  if (request.method === 'POST') {
    assert.equal(pathname, '/payouts');
    const payload = await request.json();
    const { id, cents } = payload;
    assert(['500', '100'].includes(cents));
    assert.deepEqual(payload, { tenant, merchant, recipient, id, cents, currency: 'CNY' });
    assert.equal(request.headers.get('idempotency-key'), id);
    const order = orders.get(id) ?? { payload, verified: false, sends: 0, reads: 0 };
    orders.set(id, order);
    order.sends++;
    assert.equal(order.sends, 1);
    // 接收成功后故意超过业务客户端的八秒超时。另一路故意让提交响应与终态相反。
    if (cents === '500') await wait(12000);
    order.responded = true;
    return Response.json({ ...payload, state: 'paid', reference: 'not_authoritative' });
  }
  assert.equal(request.method, 'GET');
  const order = orders.get(pathname.split('/').at(-1));
  assert(order);
  assert.equal(pathname, `/payouts/${order.payload.id}`);
  if (!order.reads) order.queriedBeforeResponse = !order.responded;
  order.reads++;
  if (order.payload.cents === '100')
    return Response.json({ ...order.payload, state: 'failed', reference: null });
  return Response.json({
    ...order.payload,
    recipient: order.verified ? recipient : 'other',
    state: 'paid',
    reference: 'lab_bank_1',
  });
}

export async function exercisePayout({ tenant, db, sql, config, call, origin, member, json }) {
  const { issueSession } = await import('../../packages/identity/index.ts');
  const { reconcilePayouts } = await import('../../packages/finance/payout.ts');
  const { balance } = await import('../../packages/ledger/index.ts');
  await call('/api/agents', { email });
  const [{ buyer }] = config.payout.beneficiaries;
  const token = await issueSession(db, tenant, buyer);
  const agent = (path, body, expected) => json(origin + path, body, expected, token);
  await call('/api/finance/relations', { email: 'customer@example.org', parent: email, bps: 5000 });
  // 通过站内下单和领取形成真实佣金，不直接修改账户余额。
  const { sku } = await call('/api/offers', {
    title: '代理结算测试',
    price: '1500',
    cost: '300',
    available: 1,
    published: true,
  });
  const { code } = await call('/api/vouchers', { cents: '1500' });
  await member('/api/redeem', { code });
  const purchase = await member('/api/orders', { sku, requestId: randomUUID(), expectedCents: '1500' });
  await member(`/api/orders/${purchase.id}/claim`, {});
  const funds = async (wallet, pending) => {
    const finance = await agent('/api/finance');
    assert.equal(finance.wallet, wallet);
    assert.equal(finance.withdrawable, wallet);
    assert.equal(await balance(db, tenant, 'payout_pending'), BigInt(pending));
    return finance.withdrawals;
  };
  await funds('600', '0');
  for (const cents of ['500', '100']) {
    const delayed = cents === '500';
    const request = { requestId: randomUUID(), cents };
    await agent('/api/withdrawals', request);
    await agent('/api/withdrawals', request);
    const rows = await funds(delayed ? '100' : '0', cents);
    const pending = rows.filter((w) => w.state === 'pending');
    assert.equal(pending.length, 1);
    const [{ id }] = pending;
    const action = (mode) => `/api/withdrawals/${id}/${mode}`;
    const audit = (confirm) => json(`${url}/lab/check`, { id, confirm }, 200, config.control);
    const body = { confirm: true, cents };
    await call(action('send'), body, 409);
    await agent(action('approve'), {}, 403);
    await call(action('approve'), {});
    await call(action('send'), { ...body, cents: '1' }, 409);
    await call(action('pay'), { reference: 'manual' }, 409);
    assert.equal((await audit()).sends, 0);
    const start = performance.now();
    await call(action('send'), body);
    await call(action('send'), body, 409);
    if (delayed) {
      assert(performance.now() - start >= 7800);
      await call(action('reject'), {}, 409);
      const [held] = await funds('100', '500');
      assert.equal(held.gateway, 'unknown');
      assert.equal(held.state, 'approved');
      const first = await audit(true);
      assert.equal(first.sends, 1);
      assert.equal(first.reads, 1);
      // 仅推进查单时间。定时进程和并发驱动通过同一生产函数争用原号。
      await sql`UPDATE payout_requests SET next_check=clock_timestamp() WHERE tenant=${tenant} AND id=${id}`;
      await Promise.all([reconcilePayouts(db), reconcilePayouts(db)]);
    }
    const resolved = (await funds('100', '0')).find((w) => w.id === id);
    assert.equal(resolved.gateway, delayed ? 'paid' : 'failed');
    assert.equal(resolved.state, delayed ? 'paid' : 'rejected');
    assert.equal(resolved.reference, delayed ? 'lab_bank_1' : null);
    assert.deepEqual(await audit(), { sends: 1, reads: delayed ? 2 : 1 });
  }
  console.log('代理佣金、审批后单次发送、超时冻结、原号核对和失败退回通过');
}
