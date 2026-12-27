import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installUsdt } from '../../apps/api/usdt.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { Invalid, networks, proof, quote, review } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());

it('唯一尾数与人工核对，确认不足、重复链上事件都不能多记账', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = { tenant, buyer: randomUUID(), role: 'admin' as const };
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
  (${tenant},${buyer},'member@test.dev','member','测试'),(${tenant},${admin.buyer},'admin@test.dev','admin','测试')`);
  const config = networks(
    JSON.stringify([
      {
        network: 'ERC20',
        address: `0x${'a'.repeat(40)}`,
        contract: `0x${'b'.repeat(40)}`,
        confirmations: 12,
        cnyRate: '7.1234',
      },
    ])
  );
  await Promise.all(
    [1, 2].map(() =>
      quote(db, { tenant, buyer }, { network: 'ERC20', requestId: randomUUID(), whole: 10 }, config)
    )
  );
  const rows = await db.execute<{ id: string; units: string }>(
    sql`SELECT id,units::text FROM usdt_topups WHERE tenant=${tenant} ORDER BY units`
  );
  expect(rows.map((r) => r.units)).toEqual(['100001', '100002']);
  for (const row of rows) await proof(db, { tenant, buyer }, { id: row.id, hash: 'c'.repeat(64) });
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.set('actor', admin);
    await next();
  });
  installUsdt(app, db, config);
  expect(await (await app.request('/api/usdt')).json()).toMatchObject({
    networks: [],
    items: [{ own: false }, { own: false }],
  });
  expect(
    (
      await app.request('/api/usdt/quote', {
        method: 'POST',
        body: JSON.stringify({ network: 'ERC20', requestId: randomUUID(), whole: 10 }),
      })
    ).status
  ).toBe(403);
  const [clock] = await db.execute<{ utc: string }>(
    sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS utc`
  );
  const input = {
    action: 'confirm' as const,
    id: rows[0].id,
    eventIndex: 0,
    amount: '10.0001',
    at: clock.utc,
    confirmations: 12,
  };
  await expect(review(db, admin, { ...input, confirmations: 11 })).rejects.toThrow(Invalid);
  await expect(review(db, admin, { ...input, amount: '10.0002' })).rejects.toThrow(Invalid);
  await Promise.all([review(db, admin, input), review(db, admin, input)]);
  await expect(review(db, admin, { ...input, id: rows[1].id, amount: '10.0002' })).rejects.toThrow();
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(7123n);
  expect((await inspect(db, tenant)).count).toBe(0);
});
