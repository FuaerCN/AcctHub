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
  assert.equal(state.offers.length, 2);
  const { sku, price } = state.offers.find((item) => item.title === 'Studio');
  const cmd = { sku, expectedCents: price, requestId: randomUUID() };
  const { id } = await call('/api/orders', cmd, member);
  assert.equal((await call('/api/orders', cmd, member)).id, id);
  assert.equal((await call('/api/store', null, member)).balance, '3710');
  await call(`/api/orders/${id}/refund`, {}, member);
  assert.equal((await call('/api/store', null, member)).balance, '5000');
  const next = await call('/api/orders', { ...cmd, requestId: randomUUID() }, member);
  await call(`/api/orders/${next.id}/claim`, {}, member);
  assert.equal((await call(`/api/orders/${next.id}`, null, member)).state, 'claimed');
  await call('/api/topups', {}, member, 403);
  const admin = await login('admin');
  const info = await call('/api/auth/me', null, admin);
  assert.equal(info.slug, slug);
  assert.equal(info.role, 'admin');
  assert.equal((await call('/api/auth/me', null, await login('agent'))).role, 'agent');
  const isolated = await login('member', randomBytes(32).toString('hex'));
  assert.notEqual((await call('/api/auth/me', null, isolated)).slug, slug);
  await call(`/api/orders/${id}`, null, isolated, 404);
  await call('/api/auth/logout', {}, member);
  await call('/api/auth/me', null, member, 401);
  console.log('演示登录、三角色、跨店隔离、模拟购买、重复请求、退款、领取与退出通过');
}
