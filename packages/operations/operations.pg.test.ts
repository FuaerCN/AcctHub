import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession } from '../identity/index.ts';
import { balance, post, reconcile } from '../ledger/index.ts';
import { place } from '../reseller/index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());

function user(token: string) {
  return (path: string, data?: object) =>
    app.request(`/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}

async function setup() {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@test.local', randomUUID());
  const admin = user(await issueSession(db, tenant, buyer));
  const member = randomUUID(),
    email = 'buyer@test.local';
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${member},${email},'disabled')`
  );
  const customer = user(await issueSession(db, tenant, member));
  await post(db, tenant, 'opening', 'cash', `wallet:${member}`, 1000n);
  const card = randomUUID();
  const { sku } = (await (
    await admin('offers', {
      title: '会员卡',
      price: '200',
      cost: '80',
      available: 4,
      codes: [card, randomUUID(), randomUUID(), randomUUID()],
    })
  ).json()) as { sku: string };
  const buy = async (coupon?: string) =>
    (await (
      await customer('orders', {
        sku,
        expectedCents: coupon ? '170' : '200',
        requestId: randomUUID(),
        coupon,
      })
    ).json()) as { id: string };
  return { admin, customer, tenant, buyer, member, email, sku, card, buy };
}
const path = 'manage/orders';
const reason = '客户取消购买';
it('订单搜索、租户与角色隔离，卡密及优惠券不回传，重复退款仅一条审计并恢复库存与券', async () => {
  const { admin, customer, tenant, buyer, member, email, card, buy } = await setup();
  const other = await setup();
  const code = 'TOP-SECRET';
  expect((await admin('coupons', { code, cents: '30', limit: 1, days: 1 })).status).toBe(200);
  const { id } = await buy(code);
  const url = `${path}/${id}`,
    action = `${url}/refund`;
  for (const endpoint of [path, url, action])
    expect((await customer(endpoint, endpoint === action ? { reason } : undefined)).status).toBe(403);
  expect((await other.admin(url)).status).toBe(404);
  expect((await other.admin(action, { reason })).status).toBe(404);
  expect(await (await other.admin(path)).json()).toEqual({ items: [], more: false });
  for (const q of [email.toUpperCase(), id])
    expect(await (await admin(`${path}?q=${q}&state=reserved`)).json()).toMatchObject({
      items: [{ id, price: '170', channel: 'store' }],
    });
  const detail = await (await admin(url)).json();
  expect(detail).toMatchObject({ id, discount: '30', refundable: true });
  for (const value of [card, code, email, member]) expect(JSON.stringify(detail)).not.toContain(value);
  expect((await admin(action, { reason: ' ' })).status).toBe(400);
  const results = await Promise.all([admin(action, { reason }), admin(action, { reason })]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect((await admin(action, { reason: '其他' })).status).toBe(409);
  expect(await balance(db, tenant, `wallet:${member}`)).toBe(1000n);
  expect(
    await db.execute(sql`select actor,reason from operator_refunds where tenant=${tenant}`)
  ).toMatchObject([{ actor: buyer, reason }]);
  expect(
    await db.execute(sql`select id from stock_cards where tenant=${tenant} and order_id is null`)
  ).toHaveLength(4);
  expect(await (await admin(url)).json()).toMatchObject({
    state: 'refunded',
    refundable: false,
    adminRefund: expect.any(String),
  });
  expect((await buy(code)).id).toBeTruthy();
  expect(await reconcile(db, tenant)).toEqual([]);
});
it('领取与管理退款争用同一订单锁，售后仅回传状态，拼团拒绝后台退款', async () => {
  const { tenant, admin, customer, sku, buy, member } = await setup();
  const { id } = await buy();
  const [claim, refund] = await Promise.all([
    customer(`orders/${id}/claim`, {}),
    admin(`${path}/${id}/refund`, { reason }),
  ]);
  expect([claim.status, refund.status].sort()).toEqual([200, 409]);
  expect(await balance(db, tenant, `wallet:${member}`)).toBe(claim.ok ? 800n : 1000n);
  const claimed = await buy();
  expect((await customer(`orders/${claimed.id}/claim`, {})).ok).toBe(true);
  expect(
    (await customer('support', { orderId: claimed.id, revision: 0, action: 'message', body: '私密内容' })).ok
  ).toBe(true);
  const detail = await (await admin(`${path}/${claimed.id}`)).json();
  expect(detail).toMatchObject({ support: 'message', refundable: false });
  expect(JSON.stringify(detail)).not.toContain('私密内容');
  const group = (await (
    await admin('groups', {
      sku,
      goal: 2,
      price: '150',
      deadline: new Date(Date.now() + 3600000).toISOString(),
    })
  ).json()) as { id: string };
  expect(group.id).toBeTruthy();
  const joined = (await (await customer(`groups/${group.id}/join`, { expectedCents: '150' })).json()) as {
    id: string;
  };
  expect(await (await admin(`${path}?state=forming`)).json()).toMatchObject({
    items: [{ id: joined.id, channel: 'group' }],
  });
  expect((await admin(`${path}/${joined.id}/refund`, { reason })).status).toBe(409);
});
it('分销订单只展示渠道与撤销状态，不包含交付内容或冲正原因', async () => {
  const { tenant, member, admin, email, sku } = await setup();
  await admin('agents', { email });
  const { order, delivery } = await db.transaction((tx) =>
    place(
      tx,
      { tenant, buyer: member, role: 'agent' },
      { sku, expectedCents: '200', requestId: randomUUID() }
    )
  );
  const url = `${path}/${order.id}`;
  expect(delivery).toBeTruthy();
  const before = await (await admin(url)).json();
  expect(before).toMatchObject({ channel: 'reseller', state: 'claimed', refundable: false });
  expect(JSON.stringify(before)).not.toContain(delivery);
  expect((await admin(`${url}/refund`, { reason })).status).toBe(409);
  expect((await admin('finance/reversals', { id: order.id, reason })).ok).toBe(true);
  const after = await (await admin(url)).json();
  expect(after).toMatchObject({ state: 'revoked', refundable: false, revoked: expect.any(String) });
  expect(JSON.stringify(after)).not.toContain(reason);
  expect(await (await admin(`${path}?state=claimed`)).json()).toMatchObject({ items: [] });
});
