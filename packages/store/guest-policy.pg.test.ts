import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { saveProduct } from './editor.ts';
import { guestAllowed, guestPolicy, setGuestPolicy } from './guest-policy.ts';
import { decideListing } from './listings.ts';

it('游客默认值可被单品覆盖，祖先禁令适用于全部分店，陈旧配置不能覆盖最新设置', async () => {
  const url = process.env.ACCT_TEST_URL;
  if (!url || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('缺少隔离测试库');
  const owner = postgres(url, { max: 1 });
  const endpoint = new URL(url);
  endpoint.username = 'accthub_runtime';
  endpoint.password = process.env.STORE_RUNTIME_PASSWORD;
  const connection = postgres(endpoint.href, { max: 1 });
  const scoped = tenantDatabase(drizzle(connection));
  const platform = platformDatabase(drizzle(connection));
  const root = randomUUID(),
    child = randomUUID(),
    shop = randomUUID(),
    buyer = randomUUID(),
    agent = randomUUID();
  const actor = (tenant: string) => ({ tenant, buyer, role: 'admin' as const });
  try {
    for (const tenant of [root, child, shop]) {
      await owner`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
      await owner`insert into accounts(tenant,buyer,email,role,password_hash) values
  (${tenant},${buyer},'admin@example.org','admin','-'),(${tenant},${agent},'agent@example.org','agent','-')`;
    }
    await owner`insert into branches(parent,agent,branch,administrator) values
  (${root},${agent},${child},${buyer}),(${child},${agent},${shop},${buyer})`;
    const product = {
      navigation: 0,
      title: '测试许可',
      price: '100',
      cost: '0',
      kind: 'license' as const,
      available: 1,
      instant: false,
      published: true,
      featured: false,
      category: '',
      description: '',
      tags: [],
      warranty: 0,
    };
    const { sku } = await withTenant(shop, () => saveProduct(scoped, actor(shop), product));
    const [listing] = await owner`select listing_revision from offers where tenant=${shop} and sku=${sku}`;
    await decideListing(platform, actor(child), {
      branch: shop,
      sku,
      version: listing.listing_revision,
      approve: true,
      note: '',
    });
    const defaultOff = { version: 0, enabled: false, allowBranches: true };
    expect(await guestAllowed(platform, shop, sku)).toBe(true);
    expect(await guestAllowed(platform, root, sku)).toBe(false);
    expect(await withTenant(shop, () => setGuestPolicy(scoped, actor(shop), defaultOff))).toBe(true);
    expect(
      await withTenant(shop, () => setGuestPolicy(scoped, actor(shop), { ...defaultOff, enabled: true }))
    ).toBe(false);
    expect(await guestAllowed(platform, shop, sku)).toBe(false);
    const edit = async (guestPolicy: 'allow' | 'inherit' | 'members') => {
      const [row] = await owner`select version from offers where tenant=${shop} and sku=${sku}`;
      return withTenant(shop, () =>
        saveProduct(scoped, actor(shop), { ...product, sku, version: Number(row.version), guestPolicy })
      );
    };
    await edit('allow');
    expect(await guestAllowed(platform, shop, sku)).toBe(true);
    expect(await guestPolicy(platform, { slug: shop })).toMatchObject({
      enabled: false,
      overrides: { [sku]: true },
    });
    expect(await withTenant(child, () => guestPolicy(scoped, { tenant: shop }))).toBeUndefined();
    expect(
      await withTenant(root, () =>
        setGuestPolicy(scoped, actor(root), { version: 0, enabled: true, allowBranches: false })
      )
    ).toBe(true);
    expect(await guestAllowed(platform, shop, sku)).toBe(false);
    expect(await withTenant(shop, () => scoped.transaction((tx) => guestAllowed(tx, shop, sku)))).toBe(false);
    expect(await withTenant(shop, () => guestPolicy(scoped, { tenant: shop }))).toMatchObject({
      restricted: true,
    });
    expect(
      await withTenant(root, () =>
        setGuestPolicy(scoped, actor(root), { version: 1, enabled: true, allowBranches: true })
      )
    ).toBe(true);
    expect(await guestAllowed(platform, shop, sku)).toBe(true);
    await edit('inherit');
    expect(await guestAllowed(platform, shop, sku)).toBe(false);
    await withTenant(shop, () =>
      setGuestPolicy(scoped, actor(shop), { version: 1, enabled: true, allowBranches: true })
    );
    expect(await guestAllowed(platform, shop, sku)).toBe(true);
    await edit('members');
    expect(await guestAllowed(platform, shop, sku)).toBe(false);
  } finally {
    await connection.end();
    await owner.end();
  }
});
