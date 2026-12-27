import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { inspect } from '../../packages/finance/reconcile.ts';
import { issueSession } from '../../packages/identity/index.ts';
import { balance } from '../../packages/ledger/index.ts';
import { fixture } from '../store-fixture.ts';

const sql = postgres(process.env.DATABASE_URL, {
  connection: { 'accthub.tenant': 'system' },
  max: 4,
  connect_timeout: 4,
});
const db = drizzle(sql);
const origin = process.env.STORE_ORIGIN;
assert.equal(origin, 'https://regions.test');
async function until(test, reason, timeout = 20000) {
  const end = Date.now() + timeout;
  do {
    if (await test()) return;
    await wait(150);
  } while (Date.now() < end);
  throw new Error(reason);
}
function selected(name, url = origin) {
  return until(async () => {
    try {
      const r = await fetch(`${url}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(1800) });
      return r.status === 200 && (await r.json()).ready === true && r.headers.get('x-lab-site') === name;
    } catch {
      return false;
    }
  }, `入口未选中 ${name}`);
}
try {
  const { tenant, buyer } = await fixture(db);
  const [{ sku }] = await sql`SELECT sku FROM offers WHERE tenant=${tenant}`;
  const token = await issueSession(db, tenant, buyer);
  async function order(name, body, path = '') {
    const result = await fetch(`${origin}/api/orders${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.get('x-lab-site'), name);
    return result.json();
  }
  const command = () => ({ sku, requestId: randomUUID(), expectedCents: '1290' });
  const one = command(),
    two = command(),
    three = command();
  await Promise.all([selected('a'), selected('b', 'http://site-b:8080')]);
  const first = await sql.begin(async (tx) => {
    // 写时间线时暂时排队，使进程被终止时租约已经生效，而事件尚未完成。
    await tx`LOCK TABLE purchase_timeline IN SHARE MODE`;
    const { id } = await order('a', one);
    await until(
      async () =>
        (
          await tx`SELECT 1 FROM jobs WHERE tenant=${tenant} AND job_key=${`reserved:${id}`} AND status='leased' AND generation=1`
        ).length === 1,
      'A 未能领取任务',
      9000
    );
    const start = Date.now();
    console.log('已观察到 A 持有租约');
    await selected('b');
    console.log('从触发故障到 B 入口就绪（毫秒）', Date.now() - start);
    return id;
  });
  const replay = await Promise.all([order('b', one), order('b', one)]);
  for (const row of replay) assert.equal(row.id, first);
  assert.equal((await order('b', {}, `/${first}/claim`)).state, 'claimed');
  const second = (await order('b', two)).id;
  const done = async (key, generation) =>
    (
      await sql`SELECT 1 FROM jobs WHERE tenant=${tenant} AND job_key=${key} AND status='done' AND generation=${generation}`
    ).length === 1;
  await until(() => done(`claimed:${first}`, 1), 'B 未处理领取事件');
  await until(() => done(`reserved:${second}`, 1), 'B 未处理新交易');
  assert.equal(
    (
      await sql`SELECT 1 FROM jobs WHERE tenant=${tenant} AND job_key=${`reserved:${first}`} AND status='leased' AND generation=1 AND available_at>now()`
    ).length,
    1
  );
  console.log('B 已处理新任务，等待 A 的首代租约自然到期');
  await until(() => done(`reserved:${first}`, 2), 'B 未能在租约到期后接管原任务', 75000);
  assert.equal(
    (
      await sql`SELECT 1 FROM purchase_timeline WHERE tenant=${tenant} AND order_id=${first} AND state='reserved'`
    ).length,
    1
  );
  console.log('B 已完成接管');
  await selected('a');
  console.log('流量已返回 A');
  await until(() => existsSync('/tmp/b-stopped'), 'B 未停止');
  assert.equal((await order('a', two)).id, second);
  assert.equal((await order('a', {}, `/${second}/refund`)).state, 'refunded');
  assert.equal((await order('a', one)).state, 'claimed');
  const [x, y] = await Promise.all([order('a', three), order('a', three)]);
  assert.equal(x.id, y.id);
  assert.equal((await order('a', {}, `/${x.id}/claim`)).state, 'claimed');
  await until(
    async () => (await sql`SELECT 1 FROM jobs WHERE tenant=${tenant} AND status='done'`).length === 6,
    'A 恢复后未完成余下任务'
  );
  assert.equal((await sql`SELECT 1 FROM jobs WHERE tenant=${tenant}`).length, 6);
  assert.equal((await sql`SELECT 1 FROM purchases WHERE tenant=${tenant}`).length, 3);
  assert.equal((await sql`SELECT 1 FROM purchase_timeline WHERE tenant=${tenant}`).length, 6);
  assert.equal((await sql`SELECT available FROM offers WHERE tenant=${tenant}`)[0].available, 1);
  assert.equal(await balance(db, tenant, `wallet:${buyer}`), 2420n);
  assert.equal(await balance(db, tenant, 'sales'), 2580n);
  assert.equal(await balance(db, tenant, 'unearned'), 0n);
  const report = await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' });
  assert.equal(report.count, 0, JSON.stringify(report.samples));
  console.log('三笔订单、六条任务与时间线、库存及账本一致');
  console.log('已完成核验');
} finally {
  await sql.end({ timeout: 3 });
}
