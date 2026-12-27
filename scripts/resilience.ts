import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { inspect } from '../packages/finance/reconcile.ts';
import { issueSession } from '../packages/identity/index.ts';
import { balance, post } from '../packages/ledger/index.ts';
import { Latency } from './latency.ts';
import { temporaryDatabase } from './temporary-postgres.ts';

const seconds = Number(process.argv[2] ?? 180);
assert(Number.isInteger(seconds) && seconds >= 5 && seconds <= 86400, '压测时长应为 5 至 86400 秒');
// 超过一小时的耐久演练限制生成的订单总量，避免压满本机存储。
const lanes = 6;
const intervalMs = seconds > 3600 ? Math.ceil((seconds * 1000 * lanes) / 240000) : 0;
const secret = () => randomBytes(32).toString('hex');
const keys = () => JSON.stringify({ 1: secret(), 2: secret() });
const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
const children = new Set<ChildProcess>();
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOST: '127.0.0.1',
  PORT: '0',
  NODE_ENV: 'production',
  STORE_CARD_KEYS: keys(),
  STORE_MAIL_KEYS: keys(),
  STORE_MFA_KEYS: keys(),
};
function start(name: 'api' | 'jobs', url: string) {
  const child = fork(`apps/${name}/main.ts`, [], { env: { ...env, DATABASE_URL: url }, execArgv: [] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
async function kill(child: ChildProcess) {
  if (!children.has(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}
async function until(check: () => Promise<boolean>, reason: string, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(200);
  }
  throw new Error(reason);
}
async function launch(url: string) {
  const child = start('api', url);
  const signal = AbortSignal.timeout(30000);
  const [address] = await Promise.race([
    once(child, 'message', { signal }),
    once(child, 'exit', { signal }).then(([code]) => {
      throw new Error(`接口启动失败，退出码 ${code}`);
    }),
  ]);
  const origin = `http://127.0.0.1:${address.port}`;
  const ready = async () =>
    fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2500) })
      .then(async (r) => (await r.json()).ready === true)
      .catch(() => false);
  await until(ready, '接口未就绪');
  return { child, origin, ready };
}
async function dockerCluster() {
  const rootPassword = secret();
  // Docker 的随机映射会在重启后改变，先申请一个本机空闲端口再固定映射。
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  assert(addr && typeof addr !== 'string');
  listener.close();
  await once(listener, 'close');
  const id = docker(
    'run',
    '--memory=512m',
    '--cpus=2',
    '-d',
    '-v',
    '/archive',
    '-p',
    `127.0.0.1:${addr.port}:5432`,
    '-e',
    `POSTGRES_PASSWORD=${rootPassword}`,
    'postgres:16-alpine'
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  const port = () => docker('port', id, '5432/tcp').split(':').at(-1);
  async function pgReady(container = id) {
    await until(async () => {
      try {
        docker('exec', container, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres');
        return true;
      } catch {
        return false;
      }
    }, '数据库未就绪');
  }

  try {
    await pgReady();
    return {
      password: rootPassword,
      port: port(),
      close: () => docker('rm', '-f', '-v', id),
      async restart() {
        docker('restart', '-t', '0', id);
        await pgReady();
        return port();
      },
      async restore() {
        // 冷恢复使用另一容器和空数据卷，先下线原库，禁止误读源库。
        const archive = docker(
          'inspect',
          '--format',
          '{{range .Mounts}}{{if eq .Destination "/archive"}}{{.Name}}{{end}}{{end}}',
          id
        );
        assert.match(archive, /^[a-f0-9]{64}$/);
        execFileSync(
          'docker',
          ['exec', id, 'pg_dump', '-U', 'postgres', '-Fc', '-d', 'postgres', '-f', '/archive/sample.dump'],
          { timeout: 600000 }
        );

        docker('stop', '-t', '5', id);
        const copy = docker(
          'run',
          '--memory=512m',
          '--cpus=2',
          '-d',
          '-p',
          '127.0.0.1::5432',
          '-v',
          `${archive}:/archive:ro`,
          '-e',
          `POSTGRES_PASSWORD=${rootPassword}`,
          'postgres:16-alpine'
        );
        assert.match(copy, /^[a-f0-9]{64}$/);
        try {
          await pgReady(copy);
          docker(
            'exec',
            copy,
            'createuser',
            '-U',
            'postgres',
            '--no-inherit',
            '--no-superuser',
            '--no-createdb',
            '--no-createrole',
            'accthub_runtime'
          );
          execFileSync(
            'docker',
            [
              'exec',
              copy,
              'pg_restore',
              '-U',
              'postgres',
              '--exit-on-error',
              '-d',
              'postgres',
              '/archive/sample.dump',
            ],
            { timeout: 600000 }
          );

          return {
            port: docker('port', copy, '5432/tcp').split(':').at(-1),
            close: () => docker('rm', '-f', '-v', copy),
          };
        } catch (e) {
          docker('rm', '-f', '-v', copy);
          throw e;
        }
      },
    };
  } catch (e) {
    docker('rm', '-f', '-v', id);
    throw e;
  }
}
const cluster = process.env.ACCT_TEST_PG_BIN ? await temporaryDatabase() : await dockerCluster();
const rootPassword = cluster.password,
  runtime = secret();
try {
  const root = `postgres://postgres:${rootPassword}@127.0.0.1:${cluster.port}/postgres`;
  const url = root.replace(`postgres:${rootPassword}@`, `accthub_runtime:${runtime}@`);
  execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
    stdio: 'inherit',
    env: { ...env, DATABASE_URL: root, STORE_RUNTIME_PASSWORD: runtime },
  });
  await exercise(root, url);
} finally {
  await Promise.allSettled([...children].map(kill));
  cluster.close();
}

async function exercise(root: string, url: string) {
  const sql = postgres(url, { connection: { 'accthub.tenant': 'system' }, max: 3, connect_timeout: 4 });
  const admin = postgres(root, { max: 2, connect_timeout: 4 });
  const db = drizzle(sql);
  try {
    const tenant = randomUUID(),
      buyer = randomUUID(),
      sku = randomUUID(),
      wallet = `wallet:${buyer}`;
    const stock = 1000000,
      initial = 100000000n;
    await sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
    await sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'test@example.org','admin','-')`;
    await sql`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'单品',100,40,${stock})`;
    await post(db, tenant, 'seed', 'cash', wallet, initial);
    await post(db, tenant, 'goods', 'inventory', 'equity', BigInt(stock * 40));
    let token = await issueSession(db, tenant, buyer);
    let refreshedAt = Date.now();
    const nodes = [await launch(url), await launch(url)];
    const ids = new Set<string>();
    let claimed = 0;
    const times = new Latency(),
      minute = new Latency();
    const interrupted = new Set<ChildProcess>();
    let retries = 0;
    async function send(i: number, path: string, body: object, measure = false) {
      const t = performance.now();
      const instance = nodes[i];
      const deliver = (origin: string) =>
        fetch(`${origin}/api/${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
      // 只重放本次主动中断的实例上的在途操作，其他故障必须显式失败。
      const read = async (origin: string) => {
        const response = await deliver(origin);
        return { response, bodyText: await response.text() };
      };
      const { response: r, bodyText } = await read(instance.origin).catch((error) => {
        if (!measure || !interrupted.has(instance.child) || !(error instanceof TypeError)) throw error;
        retries++;
        return read(nodes[1 - i].origin);
      });
      const data = JSON.parse(bodyText) as {
        id: string;
        state: string;
        code: string;
        remaining: string;
        version: number;
      };
      if (measure) {
        const ms = performance.now() - t;
        times.add(ms);
        minute.add(ms);
      }
      if (!r.ok && !(r.status === 409 && data.code === 'ORDER_FINAL'))
        throw new Error(`${path} ${r.status} ${data.code}`);
      return data;
    }
    const cmd = () => ({ sku, requestId: randomUUID(), expectedCents: '100' });
    // 在数据库确认请求已被行锁阻塞后切断进程，重试仍使用最初的命令。
    const first = cmd();
    await admin.begin(async (tx) => {
      await tx`select 1 from offers for update`;
      const pending = send(0, 'orders', first).then(
        () => false,
        () => true
      );
      await until(
        async () =>
          (
            await admin`select 1 from pg_stat_activity where usename='accthub_runtime' and wait_event_type='Lock' and query like '%from offers%'`
          ).length > 0,
        '下单没有等待行锁',
        9000
      );
      await kill(nodes[0].child);
      assert(await pending);
    });
    const order = await send(1, 'orders', first);
    ids.add(order.id);
    nodes[0] = await launch(url);
    assert.equal((await send(0, 'orders', first)).id, order.id);
    // 强制进程在已领取任务、尚未写入时间线时退出。
    await admin.begin(async (tx) => {
      await tx`lock table purchase_timeline in access exclusive mode`;
      const worker = start('jobs', url);
      await until(
        async () => (await sql`select 1 from jobs where status='leased'`).length === 1,
        '任务未被领取'
      );
      await kill(worker);
    });
    const crash = Date.now();
    assert.equal(String(await cluster.restart()), new URL(url).port, '重启后数据库端口变化');
    for (const node of nodes) await until(node.ready, '数据库重启后接口未恢复');
    console.info('数据库恢复至双实例就绪耗时（毫秒）', Date.now() - crash);
    assert.equal((await send(0, 'orders', first)).id, order.id);
    assert.equal((await send(1, `orders/${order.id}/refund`, {})).state, 'refunded');
    const workers = [start('jobs', url), start('jobs', url)];

    let running = true;
    const started = performance.now();
    const deadline = started + seconds * 1000;

    let worstMinute = 0;
    let lastProgress = started;
    let longestGap = 0;
    const interval = setInterval(() => {
      const p95 = minute.percentile(0.95);
      minute.reset();
      worstMinute = Math.max(worstMinute, p95);
      console.log(
        new Date().toISOString(),
        '压测采样',
        Math.round((performance.now() - started) / 1000),
        '秒，累计',
        times.count,
        '请求，最近一分钟 P95 毫秒',
        p95
      );
    }, 60000);
    let rotations = 0;
    async function hot(lane: number) {
      const i = lane % 2;
      while (running && performance.now() < deadline) {
        const now = performance.now();
        longestGap = Math.max(longestGap, now - lastProgress);
        lastProgress = now;
        if (
          lane === 0 &&
          seconds >= 60 &&
          rotations < 2 &&
          performance.now() - started >= ((rotations + 1) * seconds * 1000) / 3
        ) {
          const n = rotations++;
          const victim = nodes[n];
          interrupted.add(victim.child);
          // 先把后续请求引到存活节点，再同时中断一个接口和一个任务进程。
          nodes[n] = nodes[1 - n];
          await Promise.all([kill(victim.child), kill(workers[n])]);
          workers[n] = start('jobs', url);
          nodes[n] = await launch(url);
          assert(await nodes[1 - n].ready());
          console.log('负载中已替换接口和任务进程', n + 1);
        }
        // 生产会话有效期十二小时，演练按六小时更换合成账号的会话。
        if (lane === 0 && Date.now() - refreshedAt >= 6 * 3600000) {
          token = await issueSession(db, tenant, buyer);
          refreshedAt = Date.now();
        }
        const input = cmd();
        const [a, b] = await Promise.all([
          send(i, 'orders', input, true),
          send(1 - i, 'orders', input, true),
        ]);
        assert.equal(a.id, b.id);
        assert(!ids.has(a.id));
        ids.add(a.id);
        const [c, r] = await Promise.all([
          send(i, `orders/${a.id}/claim`, {}, true),
          send(1 - i, `orders/${a.id}/refund`, {}, true),
        ]);
        assert(
          (c.state === 'claimed' && r.code === 'ORDER_FINAL') ||
            (r.state === 'refunded' && c.code === 'ORDER_FINAL')
        );
        if (c.state === 'claimed') claimed++;
        if (intervalMs) await wait(Math.min(intervalMs, Math.max(0, deadline - performance.now())));
      }
    }
    try {
      await Promise.all(Array.from({ length: lanes }, (_, i) => hot(i)));
    } finally {
      clearInterval(interval);
      running = false;
    }
    assert.equal(rotations, seconds >= 60 ? 2 : 0);
    const elapsed = performance.now() - started;
    longestGap = Math.max(longestGap, performance.now() - lastProgress);
    assert(longestGap < 60000, '超过一分钟没有启动新交易，本轮不计为连续负载');
    worstMinute = Math.max(worstMinute, minute.percentile(0.95));
    console.log({
      seconds: Math.round(elapsed / 1000),
      requests: times.count,
      worstMinute,
      longestGapMs: Math.round(longestGap),
      intervalMs,
      rotations,
      retries,
      rps: Math.round((times.count * 1000) / elapsed),
      p50: times.percentile(0.5),
      p95: times.percentile(0.95),
      p99: times.percentile(0.99),
      orders: ids.size,
      claimed,
    });
    await until(
      async () => (await sql`select 1 from jobs where status<>'done' limit 1`).length === 0,
      '时间线未追平',
      300000
    );
    for (const worker of workers) assert(children.has(worker));
    const [{ n }] = await sql`select count(*)::int n from jobs where generation>1`;
    assert(n >= 1);
    assert.equal(
      (await sql`select issues from finance_status where tenant=${tenant}`)[0]?.issues,
      0,
      '未完成账本巡检'
    );
    assert.equal((await sql`select 1 from finance_alerts where tenant=${tenant} limit 1`).length, 0);
    const verify = async (conn: ReturnType<typeof postgres>) => {
      const check = drizzle(conn);
      const [broken] =
        await conn`select 1 from purchases p where not exists(select 1 from purchase_timeline t where t.tenant=p.tenant and t.order_id=p.id and t.state=p.state) or not exists(select 1 from purchase_timeline t where t.tenant=p.tenant and t.order_id=p.id and t.state='reserved') limit 1`;
      assert(!broken, '订单时间线不完整');
      const [s] =
        await conn`select (select count(*)::int from purchases) total,(select count(*)::int from purchases where state='claimed') claimed,(select count(*)::int from purchases where state='refunded') refunded,(select count(*)::int from purchase_timeline) events,(select available from offers) stock`;
      assert.deepEqual(
        { ...s },
        {
          total: ids.size,
          claimed,
          refunded: ids.size - claimed,
          events: ids.size * 2,
          stock: stock - claimed,
        }
      );
      assert.equal(await balance(check, tenant, wallet), initial - BigInt(claimed * 100));
      assert.equal(await balance(check, tenant, 'sales'), BigInt(claimed * 100));
      assert.equal(await balance(check, tenant, 'inventory'), BigInt((claimed - stock) * 40));
      assert.equal(await balance(check, tenant, 'unearned'), 0n);
      const result = await check.transaction((tx) => inspect(tx, tenant), {
        isolationLevel: 'repeatable read',
      });
      assert.equal(result.count, 0);
    };
    await verify(sql);
    const restore = Date.now();
    await Promise.all([...children].map(kill));
    const copy = await cluster.restore();
    try {
      assert(copy.port, '未分配恢复库端口');
      const newRoot = new URL(root);
      newRoot.port = String(copy.port);
      assert.notEqual(newRoot.port, new URL(root).port);
      const fresh = secret();
      execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
        stdio: 'inherit',
        env: { ...env, DATABASE_URL: newRoot.href, STORE_RUNTIME_PASSWORD: fresh },
      });
      const restoredUrl = newRoot.href.replace(`postgres:${rootPassword}@`, `accthub_runtime:${fresh}@`);
      const restored = postgres(restoredUrl, { connection: { 'accthub.tenant': 'system' } });
      try {
        await verify(restored);
        nodes[1] = await launch(restoredUrl);
        assert.equal((await send(1, 'orders', first)).id, order.id);
        await verify(restored);
      } finally {
        await restored.end();
      }
    } finally {
      // 只有 Docker 另建容器。本机恢复库和源库由同一个临时目录统一回收。
      if ('close' in copy) copy.close();
    }
    console.log('任务接管、双库账本与恢复后重放通过，备份到复核耗时（毫秒）', Date.now() - restore);
  } finally {
    await Promise.allSettled([sql.end({ timeout: 3 }), admin.end({ timeout: 3 })]);
  }
}
