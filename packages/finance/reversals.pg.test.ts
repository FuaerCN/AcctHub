import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installFinance } from '../../apps/api/finance.ts';
import { balance, post } from '../ledger/index.ts';
import { type Actor, buy, finish } from '../store/index.ts';
import { FinanceConflict, relate, requestWithdrawal, review } from './index.ts';
import { finance } from './read.ts';
import { outstanding } from './reversals.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());

it('并发撤销只退款一次，保留原成本，后续佣金按先后顺序核销，打款受欠款约束', async () => {
  const tenant = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`INSERT INTO tenants VALUES(${tenant},${tenant})`);
  async function account(role: 'admin' | 'agent' | 'member') {
    const buyer = randomUUID(),
      email = `${role}@test.dev`;
    await db.execute(
      sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},${email},${role},'测试')`
    );
    return { tenant, buyer, role, email };
  }
  const admin = await account('admin'),
    agent = await account('agent'),
    member = await account('member');
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.set('actor', admin);
    await next();
  });
  installFinance(app, db);
  const refund = (id: string) =>
    app.request('/api/finance/reversals', {
      method: 'POST',
      body: JSON.stringify({ id, reason: '售后撤销' }),
    });
  const rate = (bps: number) => relate(db, tenant, { email: member.email, parent: agent.email, bps });
  await rate(2000);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试',200,100,3)`
  );
  await post(db, tenant, 'initial', 'cash', `wallet:${member.buyer}`, 600n);
  async function claim() {
    const order = await buy(db, member, { requestId: randomUUID(), expectedCents: '200', sku });
    await finish(db, member, order.id, 'claimed');
    return order.id;
  }
  const first = await claim(),
    second = await claim();
  await requestWithdrawal(db, agent, randomUUID(), 40n);
  const [{ id }] = await db.execute<{ id: string }>(sql`SELECT id FROM withdrawals WHERE tenant=${tenant}`);
  await review(db, admin, id, 'approve', null);
  const race = await Promise.all([refund(first), refund(first)]);
  expect(race.map((r) => r.status)).toEqual([200, 200]);
  expect((await refund(second)).status).toBe(200);
  expect(await balance(db, tenant, `wallet:${member.buyer}`)).toBe(600n);
  expect(await outstanding(db, tenant, agent.buyer)).toBe(40n);
  await expect(review(db, admin, id, 'pay', '流水')).rejects.toThrow(FinanceConflict);
  await rate(3000);
  await claim();
  const debts = await db.execute(
    sql`SELECT order_id,remaining::text FROM commission_debts WHERE tenant=${tenant} ORDER BY created_at,order_id`
  );
  expect([...debts]).toEqual([
    { order_id: first, remaining: '0' },
    { order_id: second, remaining: '10' },
  ]);
  expect(await review(db, admin, id, 'reject', null)).toBe(true);
  expect(await finance(db, agent)).toMatchObject({ wallet: '30', withdrawable: '30', debt: '0' });
  expect(await finance(db, admin)).toMatchObject({
    report: { sales: '200', cost: '300', commission: '30', profit: '-130', issues: 0 },
  });
  const [offer] = await db.execute(sql`SELECT available FROM offers WHERE tenant=${tenant}`);
  expect(offer.available).toBe(0);
});
