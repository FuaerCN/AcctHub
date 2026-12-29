import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { platformDatabase } from '../database/scope.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance, post } from '../ledger/index.ts';
import { addCards, reveal } from './cards.ts';
import { allocateFunds, operatingFunds } from './funds.ts';
import { buy, finish } from './index.ts';
import { decideListing } from './listings.ts';
import { changePrepurchase, prepurchase, prepurchaseOptions } from './prepurchase.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('缺少隔离测试库');

async function setup(quantity: number) {
  const client = postgres(process.env.ACCT_TEST_URL ?? '', { max: 2 });
  const url = new URL(process.env.ACCT_TEST_URL ?? '');
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
  const runtime = postgres(url.href, { max: 2 });
  const db = platformDatabase(drizzle(runtime));
  const tenant = randomUUID(),
    branch = randomUUID(),
    source = randomUUID(),
    sku = randomUUID();
  const owner = { tenant, buyer: randomUUID(), role: 'admin' as const };
  const agent = { tenant, buyer: randomUUID(), role: 'agent' as const };
  const customer = { tenant: branch, buyer: randomUUID() };
  const input = { quantity, source, sku, branch, cents: '1000', requestId: randomUUID() };
  const codes = Array.from({ length: quantity }, () => randomUUID());
  const close = async () => {
    await runtime.end();
    await client.end();
  };
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${branch},${branch})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values
   (${tenant},${owner.buyer},'owner@example.org','-','admin'),
   (${tenant},${agent.buyer},'agent@example.org','-','agent'),
   (${branch},${randomUUID()},'agent@example.org','-','admin'),
   (${branch},${customer.buyer},'member@example.org','-','member')`;
    await client`insert into branches(parent,agent,branch,administrator)
    select ${tenant},${agent.buyer},${branch},buyer from accounts where tenant=${branch} and role='admin'`;
    await client`insert into offers(tenant,sku,title,kind,price,cost,available)
    values(${tenant},${source},'供货','card',1000,600,${quantity}),(${branch},${sku},'零售','card',1500,1000,0)`;
    await decideListing(db, owner, { branch, sku, version: 1, approve: true, note: '' });
    await addCards(db, tenant, source, codes);
    return { db, client, tenant, branch, source, sku, owner, agent, customer, input, codes, close };
  } catch (e) {
    await close();
    throw e;
  }
}

it('代理预购百张卡密，重试只扣一次，售出一张后仅分店减少库存', async () => {
  const { db, client, tenant, branch, source, sku, owner, agent, customer, input, codes, close } =
    await setup(100);
  try {
    await post(db, tenant, 'fund', 'cash', `wallet:${agent.buyer}`, 100000n);
    await expect(prepurchase(db, agent, input)).rejects.toThrow('FORBIDDEN');
    await expect(changePrepurchase(db, agent, { sku: source, enabled: true })).rejects.toThrow('FORBIDDEN');
    await changePrepurchase(db, owner, { sku: source, enabled: true });
    expect((await prepurchaseOptions(db, agent)).sources).toMatchObject([
      { sku: source, units: 100, cents: '1000' },
    ]);
    const [first, retry] = await Promise.all([prepurchase(db, agent, input), prepurchase(db, agent, input)]);
    expect(retry).toEqual(first);
    await changePrepurchase(db, owner, { sku: source, enabled: false });
    expect(await prepurchase(db, agent, input)).toEqual(first);
    await expect(prepurchase(db, agent, { ...input, quantity: 1 })).rejects.toThrow('REQUEST_CHANGED');
    expect(
      await client`select quantity,unit_cost::text from inventory_batches where tenant=${branch} and id=${first.id}`
    ).toMatchObject([{ quantity: 100, unit_cost: '1000' }]);
    expect(await client`select id from sellable_cards where tenant=${tenant}`).toHaveLength(0);
    expect(await client`select id from sellable_cards where tenant=${branch}`).toHaveLength(100);
    expect(await addCards(db, tenant, source, [codes[0]])).toBe(false);
    await post(db, branch, 'fund', 'cash', `wallet:${customer.buyer}`, 1500n);
    const order = await buy(db, customer, { sku, requestId: randomUUID(), expectedCents: '1500' });
    if (order.state === 'reserved') await finish(db, customer, order.id, 'claimed');
    expect(codes).toContain(await reveal(db, branch, customer.buyer, order.id));
    expect(await client`select available from offers where tenant=${branch} and sku=${sku}`).toMatchObject([
      { available: 99 },
    ]);
    expect(await balance(db, tenant, `wallet:${agent.buyer}`)).toBe(0n);
    expect(await balance(db, tenant, 'sales')).toBe(100000n);
    expect(await balance(db, branch, 'inventory')).toBe(-99000n);
    for (const book of [tenant, branch]) expect(await inspect(db, book)).toMatchObject({ count: 0 });
  } finally {
    await close();
  }
});

it('分店隔离、余额不足及抢购最后一张时，失败者不扣款、不写入库批次', async () => {
  const { db, client, tenant, branch, source, owner, agent, input, close } = await setup(1);
  try {
    await changePrepurchase(db, owner, { sku: source, enabled: true });
    await expect(prepurchase(db, agent, { ...input, branch: randomUUID() })).rejects.toThrow('FORBIDDEN');
    await expect(prepurchase(db, agent, input)).rejects.toThrow();
    expect(await client`select id from sellable_cards where tenant=${tenant}`).toHaveLength(1);
    await post(db, tenant, 'fund', 'cash', `wallet:${agent.buyer}`, 2000n);
    const results = await Promise.allSettled([
      prepurchase(db, agent, input),
      prepurchase(db, agent, { ...input, requestId: randomUUID() }),
    ]);
    if (results[0].status === 'rejected' && results[1].status === 'rejected') throw results[0].reason;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await balance(db, tenant, `wallet:${agent.buyer}`)).toBe(1000n);
    expect(await client`select id from prepurchase_receipts where branch=${branch}`).toHaveLength(1);
    expect(await client`select id from sellable_cards where tenant=${branch}`).toHaveLength(1);
  } finally {
    await close();
  }
});

it('混合到期日预购按原期限分批，重试不延期也不重复入库', async () => {
  const { db, client, tenant, source, branch, sku, agent, owner, input, close } = await setup(3);
  try {
    const batch = randomUUID();
    await client`insert into inventory_batches(tenant,sku,id,source,quantity,unit_cost,actor,expires_at) values(${tenant},${source},${batch},'短期',1,600,${owner.buyer},now()+interval '1 day')`;
    await client`update stock_cards set batch_id=${batch} where id=(select min(id) from stock_cards where tenant=${tenant} and sku=${source})`;
    await post(db, tenant, 'fund', 'cash', `wallet:${agent.buyer}`, 3000n);
    await changePrepurchase(db, owner, { sku: source, enabled: true });
    const receipt = await prepurchase(db, agent, input);
    expect(await prepurchase(db, agent, input)).toEqual(receipt);
    const lots =
      await client`select quantity,expires_at is null as perpetual,expires_at=(select expires_at from inventory_batches where tenant=${tenant} and id=${batch}) as same from inventory_batches where tenant=${branch} and sku=${sku} and transfer_id=${receipt.id} order by quantity`;
    expect(lots).toMatchObject([
      { quantity: 1, perpetual: false, same: true },
      { quantity: 2, perpetual: true },
    ]);
  } finally {
    await close();
  }
});

it('两店争用经营额时仅一笔成功，另一店无法透支，专款不可被父钱包重复消费', async () => {
  const { db, client, tenant, branch, owner, agent, input, source, close } = await setup(1);
  try {
    const other = randomUUID(),
      admin = randomUUID();
    await client`insert into tenants(tenant,slug) values(${other},${other})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${other},${admin},'agent@example.org','-','admin')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${tenant},${agent.buyer},${other},${admin})`;
    const wallet = `wallet:${agent.buyer}`;
    await post(db, tenant, 'fund', 'cash', wallet, 1500n);
    const set = (b: string, cents: string, revision = 0) =>
      allocateFunds(db, agent, { branch: b, cents, revision });
    const results = await Promise.allSettled([set(branch, '1000'), set(other, '1000')]);
    if (results[0].status === 'rejected' && results[1].status === 'rejected') throw results[0].reason;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await operatingFunds(db, agent)).toMatchObject({ available: '500' });
    await expect(post(db, tenant, 'unrelated', wallet, 'cash', 501n)).rejects.toThrow();
    if (results[0].status === 'fulfilled') {
      await set(branch, '0', 1);
      await set(other, '1000');
    }
    await changePrepurchase(db, owner, { sku: source, enabled: true });
    await expect(prepurchase(db, agent, input)).rejects.toThrow();
    await set(other, '500', 1);
    await set(branch, '1000', results[0].status === 'fulfilled' ? 2 : 0);
    await prepurchase(db, agent, input);
    expect(await operatingFunds(db, agent)).toMatchObject({
      available: '0',
      shops: expect.arrayContaining([
        expect.objectContaining({ branch, available: '0' }),
        expect.objectContaining({ branch: other, available: '500' }),
      ]),
    });
    expect(await balance(db, tenant, wallet)).toBe(500n);
  } finally {
    await close();
  }
});
