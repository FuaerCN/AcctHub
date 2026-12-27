import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { addCards } from './cards.ts';
import { cardKeys, open, rotate, secret, status } from './keyring.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('缺少测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
it('跨版本去重，轮换可并发续跑且旧密钥退役后仍可解密', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'admin@example.org','admin','-')`
  );
  await db.execute(
    sql`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'测试',100,10,51)`
  );
  const codes = Array.from({ length: 51 }, () => randomUUID());
  expect(await addCards(db, tenant, sku, codes)).toBe(true);
  expect(await rotate(db, tenant, buyer, 1, 2)).toEqual({ version: 2, remaining: '1' });
  expect(await addCards(db, tenant, sku, [codes[50], randomUUID()])).toBe(false);
  await expect(rotate(db, tenant, buyer, 1, 2)).rejects.toThrow('STALE');
  const next = randomUUID();
  await Promise.all([
    rotate(db, tenant, buyer, 2, 2),
    rotate(db, tenant, buyer, 2, 2),
    addCards(db, tenant, sku, [next]),
  ]);
  expect((await status(db, tenant)).remaining).toBe('0');
  using keys = cardKeys();
  const key = secret(keys, 2);
  try {
    vi.stubEnv('STORE_CARD_KEYS', JSON.stringify({ 2: key.toString('hex') }));
    expect(await status(db, randomUUID())).toEqual({ version: 2, remaining: '0' });
    const rows = await db.execute<{ sealed: string; key_version: number }>(
      sql`select sealed,key_version from stock_cards where tenant=${tenant} order by id`
    );
    using current = cardKeys();
    expect(rows.map((r) => open(secret(current, r.key_version), tenant, sku, r.sealed))).toEqual([
      ...codes,
      next,
    ]);
    vi.stubEnv('STORE_CARD_KEYS', JSON.stringify({ 2: 'aa'.repeat(32) }));
    await expect(addCards(db, tenant, sku, [randomUUID()])).rejects.toThrow('UNAVAILABLE');
  } finally {
    vi.unstubAllEnvs();
  }
});
