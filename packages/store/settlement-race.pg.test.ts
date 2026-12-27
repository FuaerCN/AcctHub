import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { type PostgresJsDatabase as Db, drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { requestWithdrawal, review, withdrawable } from '../finance/index.ts';
import { inspect } from '../finance/reconcile.ts';
import { outstanding, reverse } from '../finance/reversals.ts';
import { balance, post } from '../ledger/index.ts';
import { change } from './catalog.ts';
import { buy, finish } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 4 }),
  db = drizzle(client);
afterAll(() => client.end());

async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    agent = { tenant, buyer: randomUUID() },
    admin = { tenant, buyer: randomUUID() };
  const actor = { tenant, buyer },
    sku = randomUUID(),
    second = randomUUID();
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash)values
  (${tenant},${buyer},'buyer@example.org','agent','-'),
  (${tenant},${agent.buyer},'parent@example.org','agent','-'),
  (${tenant},${admin.buyer},'admin@example.org','admin','-')`;
  await client`insert into agent_relations(tenant,buyer,parent,bps)values(${tenant},${buyer},${agent.buyer},5000)`;
  await client`insert into offers(tenant,sku,title,price,cost,available)values
  (${tenant},${sku},'普通下单',100,40,2),(${tenant},${second},'同步分销',100,40,1)`;
  await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 500n);
  await post(db, tenant, 'opening', 'inventory', 'equity', 120n);
  const cmd = (sku: string) => ({ requestId: randomUUID(), sku, expectedCents: '100' });
  const order = await buy(db, actor, cmd(sku));
  return { actor, admin, agent, tenant, id: order.id, sku, other: cmd(second) };
}

// 第一笔事务故意保持打开，等 PostgreSQL 明确报告第二笔被它阻塞再继续。
// 不依赖调度延迟，也不允许把死锁异常当作可接受的业务冲突。
async function interleave(
  first: (tx: Db) => Promise<() => Promise<unknown>>,
  second: (tx: Db) => Promise<unknown>
) {
  let waiting: Promise<PromiseSettledResult<unknown>[]> | undefined;
  await db.transaction(async (tx) => {
    const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    const complete = await first(tx);
    let peer = 0;
    waiting = Promise.allSettled([
      db.transaction(async (other) => {
        const [p] = await other.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        peer = p.pid;
        return second(other);
      }),
    ]);
    await expect
      .poll(
        async () => {
          if (!peer) return false;
          const [status] = await client`select ${pid}::int=any(pg_blocking_pids(${peer}::int)) as blocked`;
          return status.blocked;
        },
        { timeout: 6000 }
      )
      .toBe(true);
    await complete();
  });
  const result = await waiting;
  expect(result?.[0]).toMatchObject({ status: 'fulfilled' });
}

it.each(['claimed', 'refunded', 'revoked'] as const)(
  '分销预留与普通订单 %s 形成真实等待后均能完成',
  async (target) => {
    const { tenant, actor, agent, admin, sku, id, other } = await fixture();
    if (target === 'refunded')
      await change(db, admin, {
        mode: 'update',
        sku,
        version: 2,
        item: { title: '调价后', price: '100', cost: '50', available: 1 },
      });
    if (target === 'revoked') await finish(db, actor, id, 'claimed');
    await interleave(
      async (tx) => {
        const order = await buy(tx, actor, other, 'reseller');
        return () => finish(tx, actor, order.id, 'claimed', 'reseller');
      },
      async (tx) =>
        target === 'revoked' ? reverse(tx, admin, id, '售后冲退') : finish(tx, actor, id, target)
    );
    const count = target === 'claimed' ? 2n : 1n;
    expect(await balance(db, tenant, 'unearned')).toBe(0n);
    expect(await balance(db, tenant, 'sales')).toBe(count * 100n);
    expect(await balance(db, tenant, 'inventory')).toBe(target === 'refunded' ? -100n : -40n);
    expect(await balance(db, tenant, `wallet:${actor.buyer}`)).toBe(500n - count * 100n);
    expect(await balance(db, tenant, `wallet:${agent.buyer}`)).toBe(count * 30n);
    expect(await outstanding(db, tenant, agent.buyer)).toBe(0n);
    const [item] = await client`select available from offers where tenant=${tenant} and sku=${sku}`;
    expect(item.available).toBe(target === 'refunded' ? 2 : 1);
    expect((await inspect(db, tenant)).count).toBe(0);
  }
);

it.each([true, false])('撤销与提现拒绝互相等待，撤销先执行=%s，退回款只抵扣一次', async (reversalFirst) => {
  const { tenant, actor, admin, agent, id } = await fixture();
  await finish(db, actor, id, 'claimed');
  await requestWithdrawal(db, agent, randomUUID(), 30n);
  const [w] = await client`select id from withdrawals where tenant=${tenant}`;
  await review(db, admin, w.id, 'approve', null);
  const undo = (tx: Db) => reverse(tx, admin, id, '售后冲退'),
    reject = (tx: Db) => review(tx, admin, w.id, 'reject', null);
  const [first, second] = reversalFirst ? [undo, reject] : [reject, undo];
  await interleave(async (tx) => {
    expect(await first(tx)).toBe(true);
    return async () => true;
  }, second);
  expect(await balance(db, tenant, 'payout_pending')).toBe(0n);
  expect(await balance(db, tenant, `wallet:${agent.buyer}`)).toBe(0n);
  expect(await outstanding(db, tenant, agent.buyer)).toBe(0n);
  expect(await withdrawable(db, agent)).toBe(0n);
  expect(await balance(db, tenant, `wallet:${actor.buyer}`)).toBe(500n);
  const offsets = await client`select cents::text from commission_offsets where tenant=${tenant}`;
  expect([...offsets]).toEqual([{ cents: '30' }]);
  expect((await inspect(db, tenant)).count).toBe(0);
});

it.each(['claimed', 'refunded'] as const)(
  '同一订单先完成 %s 后，另一终态只能返回业务冲突',
  async (winner) => {
    const { tenant, actor, agent, id, sku } = await fixture();
    const loser = winner === 'claimed' ? 'refunded' : 'claimed';
    await interleave(
      async (tx) => {
        expect((await finish(tx, actor, id, winner))?.state).toBe(winner);
        return async () => true;
      },
      async (tx) => {
        await expect(finish(tx, actor, id, loser)).rejects.toMatchObject({ message: 'ORDER_FINAL' });
        expect((await finish(tx, actor, id, winner))?.state).toBe(winner);
      }
    );
    const claimed = winner === 'claimed';
    expect(await balance(db, tenant, 'unearned')).toBe(0n);
    expect(await balance(db, tenant, `wallet:${actor.buyer}`)).toBe(claimed ? 400n : 500n);
    expect(await balance(db, tenant, `wallet:${agent.buyer}`)).toBe(claimed ? 30n : 0n);
    const [item] = await client`select available from offers where tenant=${tenant} and sku=${sku}`;
    expect(item.available).toBe(claimed ? 1 : 2);
    expect((await inspect(db, tenant)).count).toBe(0);
  }
);
