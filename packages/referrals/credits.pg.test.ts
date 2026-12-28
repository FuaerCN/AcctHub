import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { inspect } from '../finance/reconcile.ts';
import { reports } from '../finance/reports.ts';
import { reverse } from '../finance/reversals.ts';
import { balance, post } from '../ledger/index.ts';
import { buy, finish } from '../store/index.ts';
import { createCoupon, history } from '../store/promotions.ts';
import { bindReferral, preview, referralHistory, referrals, setCreditRate } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
async function setup() {
  const tenant = randomUUID(),
    owner = { tenant, buyer: randomUUID() },
    friend = { tenant, buyer: randomUUID(), email: 'friend@test.org' },
    admin = { tenant, buyer: randomUUID() },
    sku = randomUUID(),
    invite = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,password_hash,role,invite_code) VALUES
 (${tenant},${admin.buyer},'admin@test.org','测试','admin',gen_random_uuid()),
 (${tenant},${owner.buyer},'member@test.org','测试','member',${invite}),
 (${tenant},${friend.buyer},${friend.email},'测试','member',gen_random_uuid())`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试',300,100,20)`
  );
  await db.transaction((tx) => bindReferral(tx, friend, invite));
  await setCreditRate(db, admin, 5000, 0);
  await post(db, tenant, 'fund', 'cash', `wallet:${friend.buyer}`, 5000n);
  const cmd = () => ({ sku, expectedCents: '300', requestId: randomUUID() });
  return { tenant, owner, admin, friend, sku, cmd, wallet: `wallet:${owner.buyer}` };
}
it('邀请快照按领取返还，优惠券后抵扣不可透支，未领取退款拆分退回，撤销已消费的奖励仅冲消费金', async () => {
  const { tenant, owner, admin, friend, sku, cmd, wallet } = await setup();
  const order = await buy(db, friend, cmd());
  expect(await referrals(db, owner)).toMatchObject({ credit: '0' });
  await setCreditRate(db, admin, 0, 1);
  await Promise.all([finish(db, friend, order.id, 'claimed'), finish(db, friend, order.id, 'claimed')]);
  expect(await referrals(db, owner)).toMatchObject({ credit: '100', creditBps: 0 });
  expect(await referralHistory(db, owner)).toMatchObject({
    available: '100',
    settled: '100',
    bps: 0,
    count: 1,
    orders: [{ price: '300', cents: '100', bps: 5000, revoked: false }],
    lines: [{ kind: 'promo_reward', balance: '100', delta: '100' }],
  });
  expect(await referralHistory(db, friend)).toMatchObject({ orders: [], lines: [], settled: '0' });
  expect(await balance(db, tenant, wallet)).toBe(0n);
  await createCoupon(db, admin, { code: 'SAVE', cents: '150', days: 1, limit: 1 });
  expect(await preview(db, owner, sku, 'SAVE')).toEqual({ price: '150', maximum: '50' });
  const use = { ...cmd(), expectedCents: '150', promoCents: '50', coupon: 'SAVE' };
  await expect(buy(db, owner, { ...use, promoCents: '51' })).rejects.toThrow('PRICE_CHANGED');
  await expect(buy(db, owner, use)).rejects.toThrow();
  expect(await preview(db, owner, sku, 'SAVE')).toEqual({ price: '150', maximum: '50' });
  await post(db, tenant, 'fund2', 'cash', wallet, 1000n);
  const mixed = await buy(db, owner, use);
  expect(mixed.promoCents).toBe('50');
  expect((await history(db, owner, '', 1)).orders[0]).toMatchObject({ price: '150', promoCents: '50' });
  await expect(buy(db, owner, { ...use, promoCents: '1' })).rejects.toThrow('REQUEST_CHANGED');
  expect(await balance(db, tenant, wallet)).toBe(900n);
  await finish(db, owner, mixed.id, 'refunded');
  expect(await balance(db, tenant, wallet)).toBe(1000n);
  const winners = await Promise.allSettled([
    buy(db, owner, { ...cmd(), promoCents: '100' }),
    buy(db, owner, { ...cmd(), promoCents: '100' }),
  ]);
  const success = winners.filter((r) => r.status === 'fulfilled');
  expect(success).toHaveLength(1);
  const used = success[0].value;
  await finish(db, owner, used.id, 'claimed');
  expect(await balance(db, tenant, wallet)).toBe(800n);
  await reverse(db, admin, order.id, '退款');
  expect(await referrals(db, owner)).toMatchObject({ pending: '100', credit: '0' });
  expect(await referralHistory(db, owner)).toMatchObject({
    available: '-100',
    settled: '0',
    orders: [{ revoked: true }],
  });
  expect(await balance(db, tenant, wallet)).toBe(800n);
  await reverse(db, admin, used.id, '撤销抵扣单');
  expect(await referrals(db, owner)).toMatchObject({ pending: '0', credit: '0' });
  expect(await balance(db, tenant, wallet)).toBe(1000n);
  expect((await inspect(db, tenant)).count).toBe(0);
  const day = (d: number) => new Date(Date.now() + 86400000 * d).toISOString().slice(0, 10);
  expect((await reports(db, tenant, { from: day(-1), to: day(1) })).total).toMatchObject({
    sales: '0',
    cost: '200',
    profit: '-200',
    refunds: '600',
  });
});
it('分佣和消费金互斥，即使代理分润四舍为零也不再奖励普通邀请人', async () => {
  const { tenant, friend, owner, admin, cmd } = await setup();
  const agent = randomUUID();
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,password_hash,role) VALUES (${tenant},${agent},'agent@test.org','测试','agent')`
  );
  await db.execute(sql`INSERT INTO agent_relations VALUES(${tenant},${friend.buyer},${agent},1)`);
  const order = await buy(db, friend, cmd());
  await finish(db, friend, order.id, 'claimed');
  expect(await referrals(db, owner)).toMatchObject({ credit: '0' });
  await expect(setCreditRate(db, admin, 2000, 0)).rejects.toThrow('STALE');
  expect((await inspect(db, tenant)).count).toBe(0);
});

it('分店邀请奖励按下单时门槛和封顶结算，停用后新订单不奖励', async () => {
  const { tenant, owner, admin, friend, cmd } = await setup();
  const policy = { minimum: '301', maximum: '20', enabled: true };
  await setCreditRate(db, admin, 5000, 1, policy);
  const below = await buy(db, friend, cmd());
  await setCreditRate(db, admin, 5000, 2, { ...policy, minimum: '300' });
  const capped = await buy(db, friend, cmd());
  await setCreditRate(db, admin, 5000, 3, { ...policy, minimum: '0', enabled: false });
  const disabled = await buy(db, friend, cmd());
  for (const order of [below, capped, disabled]) await finish(db, friend, order.id, 'claimed');
  expect(await referrals(db, owner)).toMatchObject({ credit: '20', creditBps: 0 });
  expect((await inspect(db, tenant)).count).toBe(0);
});
