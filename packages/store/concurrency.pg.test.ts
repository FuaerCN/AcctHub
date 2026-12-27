import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { balance, post, reconcile } from '../ledger/index.ts';
import { buy, Conflict, finish } from './index.ts';

it('并发争抢和响应重放后，退款与领取只能各自结算一次', async () => {
  if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离数据库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 16 });
  const db = drizzle(client);
  const tenant = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID(),
    actor = { tenant, buyer };
  try {
    await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
    await db.execute(
      sql`INSERT INTO accounts(tenant,buyer,email,password_hash) VALUES(${tenant},${buyer},'parallel@test.local','-')`
    );
    await db.execute(
      sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'并发订单',100,40,12)`
    );
    await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 5000n);
    await post(db, tenant, 'goods', 'inventory', 'equity', 480n);
    const commands = Array.from({ length: 48 }, () => ({
      sku,
      expectedCents: '100',
      requestId: randomUUID(),
    }));
    const attempts = await Promise.all(
      [...commands, ...commands].map(async (cmd) => {
        try {
          return (await buy(db, actor, cmd)).id;
        } catch (e) {
          if (e instanceof Conflict && e.message === 'SOLD_OUT') return null;
          throw e;
        }
      })
    );
    expect(attempts.slice(0, 48)).toEqual(attempts.slice(48));
    const ids = [...new Set(attempts.filter((id): id is string => id !== null))];
    expect(ids).toHaveLength(12);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(3800n);
    const results = await Promise.all(
      ids.map(async (id, i) => {
        const targets = i % 2 ? (['claimed', 'refunded'] as const) : (['refunded', 'claimed'] as const);
        const outcomes = await Promise.allSettled(targets.map((t) => finish(db, actor, id, t)));
        const wins = outcomes.flatMap((o) => (o.status === 'fulfilled' ? [o.value?.state] : []));
        expect(wins).toHaveLength(1);
        expect(outcomes.find((o) => o.status === 'rejected')?.reason).toMatchObject({
          message: 'ORDER_FINAL',
        });
        return wins[0];
      })
    );
    const count = results.filter((r) => r === 'claimed').length;
    expect(await balance(db, tenant, 'unearned')).toBe(0n);
    expect(await balance(db, tenant, 'sales')).toBe(BigInt(count * 100));
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(BigInt(5000 - count * 100));
    expect(await balance(db, tenant, 'inventory')).toBe(BigInt((count - 12) * 40));
    expect(await reconcile(db, tenant)).toHaveLength(0);
  } finally {
    await client.end();
  }
});
