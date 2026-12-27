import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { claim, complete, enqueue, fail } from './index.ts';
import { dueTenants, processNext } from './timeline.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('必须指定独立的 PostgreSQL 测试库');
const client = postgres(url);
const db = drizzle(client);
afterAll(async () => {
  await client.end();
});

it('并发认领唯一，任务重放不重置终态，租户相互隔离', async () => {
  const tenant = randomUUID();
  await enqueue(db, tenant, 'a', { event: 'issued' });
  expect(await claim(db, randomUUID())).toBeUndefined();
  const attempts = await Promise.all(Array.from({ length: 6 }, () => claim(db, tenant)));
  const acquired = attempts.filter((item) => item !== undefined);
  expect(acquired).toHaveLength(1);
  expect(acquired[0].payload).toEqual({ event: 'issued' });
  expect(await complete(db, acquired[0])).toBe(true);
  await enqueue(db, tenant, 'a', { event: 'issued' });
  await expect(enqueue(db, tenant, 'a', { event: 'other' })).rejects.toThrow('任务键');
  expect(await claim(db, tenant)).toBeUndefined();
});

it('租约超时禁止旧执行者提交，结果未知不再自动认领', async () => {
  const tenant = randomUUID();
  await enqueue(db, tenant, 'b', {});
  const first = await claim(db, tenant);
  if (!first) throw new Error('首次认领失败');
  await db.execute(sql`UPDATE jobs SET available_at = now() - interval '1 minute' WHERE tenant = ${tenant}`);
  const next = await claim(db, tenant);
  if (!next) throw new Error('重新认领失败');
  expect(next.generation).toBe(2);
  expect(await complete(db, first)).toBe(false);
  expect(await fail(db, first, 'STALE')).toBe(false);
  expect(await fail(db, next, 'TIMEOUT', 'unknown')).toBe(true);
  await db.execute(sql`UPDATE jobs SET available_at = now() - interval '1 minute' WHERE tenant = ${tenant}`);
  expect(await claim(db, tenant)).toBeUndefined();
});

it('完成和失败操作在等待行锁期间过期时，均不能提交旧代结果', async () => {
  const tenant = randomUUID();
  await enqueue(db, tenant, 'one', {});
  await enqueue(db, tenant, 'two', {});
  const one = await claim(db, tenant);
  const two = await claim(db, tenant);
  if (!one || !two) throw new Error('未领取两项任务');
  await db.execute(sql`UPDATE jobs SET available_at=clock_timestamp()+interval '2 seconds'
    WHERE tenant=${tenant}`);
  let pending: Promise<boolean[]> | undefined;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM jobs WHERE tenant=${tenant} FOR UPDATE`);
    pending = Promise.all([complete(db, one), fail(db, two, 'INTERRUPTED', 'dead')]);
    let locks = 0;
    for (let attempt = 0; locks !== 2 && attempt < 50; attempt++) {
      await tx.execute(sql`SELECT pg_sleep(0.02),pg_stat_clear_snapshot()`);
      const [row] = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
      locks = row.n;
    }
    expect(locks).toBe(2);
    await tx.execute(sql`SELECT pg_sleep_until(max(available_at)) FROM jobs WHERE tenant=${tenant}`);
  });
  expect(await pending).toEqual([false, false]);
  for (let i = 0; i < 2; i++) {
    const job = await claim(db, tenant);
    if (!job) throw new Error('未接管超时任务');
    expect(job.generation).toBe(2);
    expect(await complete(db, job)).toBe(true);
  }
});

it('最早三十笔失败退避后仍可认领正常任务', async () => {
  const tenant = randomUUID();
  for (let i = 0; i < 30; i++) await enqueue(db, tenant, String(i), {});
  await enqueue(db, tenant, 'ok', {});
  for (let i = 0; i < 30; i++) {
    const job = await claim(db, tenant);
    if (!job) throw new Error('认领失败');
    expect(job.key).not.toBe('ok');
    expect(await fail(db, job, 'RETRY')).toBe(true);
  }
  expect((await claim(db, tenant))?.key).toBe('ok');
  expect(await claim(db, tenant)).toBeUndefined();
});

it('异步终态先到仍按业务时间还原时间线，隔离跨租户及错误终态', async () => {
  const tenant = randomUUID();
  const other = randomUUID();
  const sku = randomUUID();
  const orderId = randomUUID();
  await db.execute(sql`INSERT INTO offers (tenant,sku,title,price,cost,available)
    VALUES (${tenant},${sku},'测试',100,25,1)`);
  await db.execute(sql`INSERT INTO purchases (tenant,buyer,request_id,id,sku,title,price,cost,state,created_at,finished_at)
    VALUES (${tenant},gen_random_uuid(),gen_random_uuid(),${orderId},${sku},'测试',100,25,'claimed',now()-interval '1 day',now())`);
  await enqueue(db, other, `reserved:${orderId}`, { orderId, state: 'reserved' });
  await enqueue(db, tenant, `claimed:${orderId}`, { orderId, state: 'claimed' });
  expect(await dueTenants(db)).toEqual(expect.arrayContaining([tenant, other]));
  expect(await processNext(db, other)).toBe('dead');
  expect(await processNext(db, tenant)).toBe('done');
  await enqueue(db, tenant, `reserved:${orderId}`, { orderId, state: 'reserved' });
  expect(await processNext(db, tenant)).toBe('done');
  await enqueue(db, tenant, `refunded:${orderId}`, { orderId, state: 'refunded' });
  expect(await processNext(db, tenant)).toBe('dead');
  expect(await processNext(db, tenant)).toBe('empty');
  const rows =
    await db.execute(sql`SELECT t.state, t.occurred_at = CASE WHEN t.state = 'reserved' THEN p.created_at ELSE p.finished_at END AS valid
    FROM purchase_timeline t JOIN purchases p ON p.id=t.order_id WHERE t.order_id=${orderId} ORDER BY t.occurred_at`);
  expect([...rows]).toEqual([
    { state: 'reserved', valid: true },
    { state: 'claimed', valid: true },
  ]);
});
