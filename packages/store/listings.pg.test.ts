import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { post } from '../ledger/index.ts';
import { archive, saveProduct } from './editor.ts';
import { buy, finish } from './index.ts';
import { copyListing, decideListing, listings, setListingPolicy } from './listings.ts';

it('分店上架审核、改价重审、停用、归档与只复制配置', async () => {
  if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('需要隔离测试库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 1 });
  const url = new URL(process.env.ACCT_TEST_URL);
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD;
  const runtime = postgres(url.href, { max: 2 });
  const platform = platformDatabase(drizzle(runtime)),
    scoped = tenantDatabase(drizzle(runtime));
  const tenant = randomUUID(),
    branch = randomUUID(),
    agent = randomUUID();
  const owner = { tenant, buyer: randomUUID(), role: 'admin' as const };
  const admin = { tenant: branch, buyer: randomUUID(), role: 'admin' as const };
  const customer = { tenant: branch, buyer: randomUUID() };
  const product = {
    navigation: 0,
    title: '原始授权',
    price: '300',
    cost: '0',
    kind: 'license' as const,
    available: 1,
    instant: false,
    published: true,
    featured: false,
    category: '',
    description: '说明',
    tags: ['测试'],
    warranty: 7,
  };
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${branch},${branch})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values
 (${tenant},${owner.buyer},'admin@example.test','-','admin'),(${tenant},${agent},'agent@example.test','-','agent'),
 (${branch},${admin.buyer},'agent@example.test','-','admin'),(${branch},${customer.buyer},'buyer@example.test','-','member')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${tenant},${agent},${branch},${admin.buyer})`;
    const { sku } = await withTenant(branch, () => saveProduct(scoped, admin, product));
    const state = async () =>
      (
        await client`select version,listing_revision as revision,published,listing_state as state from offers where tenant=${branch} and sku=${sku}`
      )[0];
    expect(await state()).toMatchObject({ published: false, state: 'pending' });
    const decision = { branch, sku, approve: true, note: '', version: Number((await state()).revision) };
    await expect(decideListing(platform, admin, decision)).rejects.toThrow('FORBIDDEN');
    await expect(decideListing(platform, { ...owner, role: 'agent' }, decision)).rejects.toThrow('FORBIDDEN');
    const race = await Promise.allSettled([
      decideListing(platform, owner, decision),
      decideListing(platform, owner, decision),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await state()).toMatchObject({ published: true, state: 'approved' });
    const policy = { branch, version: 0, mode: 'material' as const };
    await setListingPolicy(platform, owner, policy);
    await expect(setListingPolicy(platform, owner, policy)).rejects.toThrow('STALE');
    await client`update offers set price=350 where tenant=${branch} and sku=${sku}`;
    expect(await state()).toMatchObject({ published: false, state: 'pending' });
    await expect(decideListing(platform, owner, decision)).rejects.toThrow('STALE');
    await decideListing(platform, owner, {
      ...decision,
      approve: false,
      note: '请核实描述',
      version: Number((await state()).revision),
    });
    expect((await listings(platform, admin)).items).toMatchObject([
      { state: 'rejected', note: '请核实描述' },
    ]);
    await setListingPolicy(platform, owner, { branch, version: 1, mode: 'auto' });
    await client`update offers set published=true where tenant=${branch} and sku=${sku}`;
    expect(await state()).toMatchObject({ published: true });
    const copy = { sku, version: Number((await state()).version), title: '新草稿' };
    const draft = await withTenant(branch, () => copyListing(scoped, admin, copy));
    expect(
      await client`select title,description,available,published from offers where tenant=${branch} and sku=${draft.sku}`
    ).toMatchObject([{ title: '新草稿', description: '说明', available: 0, published: false }]);
    await post(platform, branch, 'deposit', 'cash', `wallet:${customer.buyer}`, 350n);
    const order = await buy(platform, customer, { sku, requestId: randomUUID(), expectedCents: '350' });
    if (order.state === 'reserved') await finish(platform, customer, order.id, 'claimed');
    const blocked = { branch, version: 2, mode: 'blocked' as const };
    await client.begin(async (tx) => {
      await tx`select sku from offers where tenant=${branch} and sku=${sku} for update`;
      await expect(setListingPolicy(platform, owner, blocked)).rejects.toThrow('CONFLICT');
    });
    expect(await state()).toMatchObject({ published: true });
    await setListingPolicy(platform, owner, blocked);
    expect(await state()).toMatchObject({ published: false });
    const version = Number((await state()).version);
    await withTenant(branch, () => archive(scoped, admin, sku, version));
    expect(await client`select state from purchases where tenant=${branch} and id=${order.id}`).toMatchObject(
      [{ state: 'claimed' }]
    );
    expect((await listings(platform, admin)).items).toMatchObject([
      { sku: draft.sku, archived: false },
      { sku, archived: true },
    ]);
  } finally {
    await runtime.end();
    await client.end();
  }
});
