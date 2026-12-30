import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { cartPlan, cartSelection, paymentRestriction } from '../contracts/payment-policy.ts';
import { tenantDatabase, withTenant } from '../database/scope.ts';
import { planCart } from './cart-plan.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');

it('购物车按收款商户与渠道拆单，表单独立，部分勾选不锁货且不会泄露商户', async () => {
  const client = postgres(process.env.ACCT_TEST_URL ?? '', { max: 1 });
  const url = new URL(process.env.ACCT_TEST_URL ?? '');
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
  const runtime = postgres(url.href, { max: 1 });
  const db = tenantDatabase(drizzle(runtime));
  const parent = randomUUID(),
    tenant = randomUUID(),
    agent = randomUUID(),
    admin = randomUUID(),
    buyer = randomUUID();
  const actor = { tenant, buyer };
  const items = Array.from({ length: 14 }, () => randomUUID());
  const read = (skus: string[]) =>
    withTenant(tenant, async () => cartPlan.parse(await planCart(db, actor, skus)));
  try {
    await client`insert into tenants(tenant,slug) values(${parent},${parent}),(${tenant},${tenant})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values
    (${parent},${agent},'cart-agent@example.org','-','agent'),
    (${parent},${admin},'cart-admin@example.org','-','admin'),
    (${tenant},${buyer},'cart-buyer@example.org','-','member')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${buyer})`;
    // 分店首次上架默认待审核，测试显式授予免审后再创建可售商品。
    await client`insert into listing_policies(tenant,branch,mode,actor,version) values(${parent},${tenant},'auto',${admin},1)`;
    for (const sku of items)
      await client`insert into offers(tenant,sku,title,price,cost,available,instant) values(${tenant},${sku},'自动发货',200,100,1,true)`;
    await client`insert into purchase_forms(tenant,sku,actor,revision,days,fields) values(${tenant},${items[13]},${buyer},1,3,'[{"name":"email"}]')`;
    const selected = await read([items[0], items[1], items[13]]);
    expect(selected).toHaveLength(2);
    expect(selected.find((g) => g.reason === 'form')?.items).toHaveLength(1);
    const combined = selected.find((g) => g.items.length === 2);
    expect(combined?.channels).toContainEqual({ provider: 'stripe', reason: 'minimum' });
    expect(combined?.channels).toContainEqual({ provider: 'usdt', reason: 'single' });
    expect(combined?.channels).toContainEqual({ provider: 'alipay', reason: null });
    const many = await read(items.slice(0, 11));
    expect(many.map((g) => g.items.length)).toEqual([9, 2]);
    expect(await withTenant(parent, () => planCart(db, actor, items))).toEqual([]);
    await client`insert into collection_rules(tenant,branch,sku,actor,merchant,revision,providers)
      values(${parent},${tenant},null,${admin},'merchant-alpha',1,'{alipay}'),
      (${parent},${tenant},${items[2]},${admin},'merchant-beta',1,'{alipay}'),
      (${parent},${tenant},${items[3]},${admin},'merchant-alpha',1,'{epay}')`;
    const collected = await read(items.slice(0, 4));
    expect(collected).toHaveLength(3);
    expect(collected.every((g) => g.collector === parent)).toBe(true);
    expect(collected.find((g) => g.items.length === 2)?.channels).toContainEqual({
      provider: 'stripe',
      reason: 'merchant',
    });
    expect(collected.find((g) => g.reason === 'channel')?.items[0].sku).toBe(items[3]);
    expect(JSON.stringify(collected)).not.toContain('merchant-');
    expect(await client`select 1 from checkouts where tenant=${tenant}`).toHaveLength(0);
    expect(await client`select 1 from offers where tenant=${tenant} and available<>1`).toHaveLength(0);
  } finally {
    await runtime.end();
    await client.end();
  }
});

it('支付资格以实际渠道金额、收款限制和支付组规则为准', () => {
  const sku = randomUUID();
  expect(cartSelection.safeParse([sku, sku.toUpperCase()]).success).toBe(false);
  expect(cartSelection.safeParse(Array.from({ length: 51 }, () => randomUUID())).success).toBe(false);
  expect(paymentRestriction('stripe', 499n, {})).toBe('minimum');
  expect(paymentRestriction('stripe', 500n, {})).toBeNull();
  expect(paymentRestriction('alipay', 500n, { collector: ['epay'] })).toBe('merchant');
  expect(paymentRestriction('epay', 500n, { collector: ['epay'], due: 600n })).toBe('full');
  expect(paymentRestriction('epay', 600n, { collector: ['epay'], due: 600n })).toBeNull();
  expect(paymentRestriction('epay', 600n, { cart: true })).toBe('single');
  expect(paymentRestriction('alipay', 500n, { walletOnly: true })).toBe('walletOnly');
});
