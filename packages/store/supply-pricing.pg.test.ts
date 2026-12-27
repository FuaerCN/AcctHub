import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { catalog, checkout } from '../contracts/store.ts';
import { post } from '../ledger/index.ts';
import { openCheckout } from './checkout.ts';
import { buy } from './index.ts';
import { createCoupon, history, previewSale } from './promotions.ts';
import { snapshot } from './read.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要临时数据库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 2 }),
  db = drizzle(client);
afterAll(() => client.end());

it('会员预览与预留、成交和历史订单同价；后续调价不重算折扣或重复核销', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID(),
    actor = { tenant, buyer };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${buyer},'member@example.org','-','admin')`;
  await client`insert into offers(tenant,sku,title,price,cost,member_bps,available) values(${tenant},${sku},'授权',1000,200,2500,2)`;
  await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 1000n);
  await createCoupon(db, actor, { code: 'SAVE', cents: '100', days: 1, limit: 2 });
  const expected = { kind: 'member', retail: '1000', discount: '100', premium: '0' };
  expect(await previewSale(db, actor, sku, 'SAVE')).toMatchObject({ ...expected, price: '700' });
  const input = { sku, requestId: randomUUID(), expectedCents: '700', coupon: 'SAVE' };
  await expect(openCheckout(db, actor, { ...input, expectedCents: '699' })).rejects.toThrow('PRICE_CHANGED');
  expect(checkout.parse(await openCheckout(db, actor, input))).toMatchObject({
    retail: '1000',
    expectedCents: '700',
    discount: '100',
  });
  await client`update offers set price=2000,member_bps=0 where tenant=${tenant} and sku=${sku}`;
  await expect(previewSale(db, actor, sku, 'SAVE')).rejects.toThrow('UNAVAILABLE');
  const paid = await buy(db, actor, input);
  expect((await buy(db, actor, input)).id).toBe(paid.id);
  expect(catalog.parse(await snapshot(db, actor)).orders[0]).toMatchObject({
    pricing: expected,
    price: '700',
  });
  expect((await history(db, actor, '', 1)).orders[0]).toMatchObject({ pricing: expected, price: '700' });
  expect((await client`select remaining from coupons where tenant=${tenant}`)[0].remaining).toBe(1);
});
