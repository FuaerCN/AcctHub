import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { inspect } from '../../packages/finance/reconcile.ts';
import { issueSession } from '../../packages/identity/index.ts';
import { balance } from '../../packages/ledger/index.ts';
import { caddyfile } from '../store-edge.mjs';
import { fixture } from '../store-fixture.ts';
import { build, cleanup, docker, image, keys, network, ready, secret, start } from './docker.mjs';

const port = (id, n) =>
  docker(['port', id, `${n}/tcp`])
    .split(':')
    .at(-1);
const publish = (n) => ['-p', `127.0.0.1::${n}`];
const password = secret(),
  runtime = secret(),
  replication = secret();
const endpoint = (host) => `postgres://accthub_runtime:${runtime}@${host}/postgres`;
const clients = [];
const nodes = new Set();
const connect = (url) => {
  const sql = postgres(url, { connect_timeout: 4, max: 3, onnotice: () => undefined });
  clients.push(sql);
  return sql;
};
async function until(test, message, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await test()) return;
    await wait(200);
  }
  throw new Error(message);
}
async function healthy(origin) {
  try {
    const r = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(1600) });
    return (await r.json()).ready === true && r.ok;
  } catch {
    return false;
  }
}
async function native(url) {
  const child = fork('apps/api/main.ts', [], {
    execArgv: [],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ...keys,
      DATABASE_URL: url,
      HOST: '127.0.0.1',
      PORT: '0',
    },
  });
  nodes.add(child);
  child.once('exit', () => nodes.delete(child));
  const [address] = await once(child, 'message', { signal: AbortSignal.timeout(20000) });
  const origin = `http://127.0.0.1:${address.port}`;
  await until(() => healthy(origin), '宿主 API 启动失败');
  return { child, origin };
}
async function stop(child) {
  if (!nodes.has(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}
const dir = mkdtempSync(join(tmpdir(), 'acct-edge-'));
async function entrance(net, host, token) {
  const name = 'failover.test';
  const targets = ['linux:3100'];
  if (process.platform === 'win32' || process.platform === 'darwin')
    targets.push(`host.docker.internal:${new URL(host).port}`);
  targets.push('candidate:3100');
  const file = join(dir, 'Caddyfile');
  // 仅实验入口额外记录实际选中的节点。TLS 信任只在本次请求生效。
  const config = caddyfile({ STORE_ORIGIN: `https://${name}`, STORE_API_NODES: JSON.stringify(targets) })
    .replace('admin off', 'admin off\n  local_certs')
    .replace(
      'header_up Host',
      'header_down X-Lab-Node {http.reverse_proxy.upstream.hostport}\n    header_up Host'
    );
  writeFileSync(file, config);
  const edge = start('edge', net, 'caddy:2-alpine', [], {}, [
    ...publish(443),
    '-v',
    `${file}:/etc/caddy/Caddyfile:ro`,
  ]);
  let ca;
  await until(async () => {
    try {
      ca = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      return ca.includes('BEGIN CERTIFICATE');
    } catch {
      return false;
    }
  }, '未生成本地证书');
  const targetPort = port(edge, 443);
  function send(path = '/readyz', body) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: targetPort,
          servername: name,
          ca,
          method: body ? 'POST' : 'GET',
          path,
          headers: {
            Host: name,
            ...(body ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : {}),
          },
          signal: AbortSignal.timeout(3500),
        },
        (r) => {
          let raw = '';
          r.setEncoding('utf8');
          r.on('data', (part) => {
            raw += part;
          });
          r.once('error', reject);
          r.once('end', () => {
            try {
              resolve({
                node: r.headers['x-lab-node'],
                status: r.statusCode,
                data: r.statusCode === 200 ? JSON.parse(raw) : null,
              });
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.once('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  const selected = async (node) =>
    until(async () => {
      const result = await send().catch(() => null);
      return result?.data?.ready === true && result.node === node;
    }, `固定入口未选中 ${node}`);
  await selected(targets[0]);
  return { send, selected, targets };
}
const pg = 'postgres:16-alpine';
const data = '/var/lib/postgresql/data';
try {
  build();
  // 只向宿主的回环地址发布动态端口。三条虚拟链路分别承载客户端、应用和主备复制。
  const a = network('zone-a', true),
    b = network('zone-b', true),
    link = network('replication');
  const primary = start(
    'primary',
    a,
    pg,
    ['postgres', '-c', 'wal_sender_timeout=5s'],
    { POSTGRES_PASSWORD: password },
    publish(5432)
  );
  await ready(primary);
  const root = `postgres://postgres:${password}@primary/postgres`;
  start(
    'migrate',
    a,
    image,
    ['node', 'scripts/pg-migrate.mjs'],
    { DATABASE_URL: root, STORE_RUNTIME_PASSWORD: runtime },
    [],
    false
  );
  const master = connect(root.replace('@primary/', `@127.0.0.1:${port(primary, 5432)}/`));
  // 复制账号只用于一次性实验集群。备用节点不能从应用网段绕过专用复制链路。
  docker(
    ['exec', '-i', primary, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'],
    {},
    `CREATE ROLE lab_stream REPLICATION LOGIN PASSWORD '${replication}';`
  );
  docker(
    ['exec', '-i', '-u', 'postgres', primary, 'tee', '-a', `${data}/pg_hba.conf`],
    {},
    '\nhost replication lab_stream all scram-sha-256\n'
  );
  await master`select pg_reload_conf()`;
  docker(['network', 'connect', '--alias', 'origin-db', link, primary]);
  function clone(name, net, origin) {
    const standby = start(name, net, pg, ['sleep', 'infinity'], { PGPASSWORD: replication }, [
      ...publish(5432),
      '--user',
      'postgres',
      '--tmpfs',
      `${data}:uid=70,gid=70,mode=0700`,
    ]);
    docker(['network', 'connect', '--alias', name, link, standby]);
    const secondary = (...args) => docker(['exec', '-u', 'postgres', standby, ...args]);
    secondary(
      'pg_basebackup',
      '-d',
      `host=${origin} user=lab_stream application_name=mirror connect_timeout=2`,
      '-D',
      data,
      '-R',
      '-X',
      'stream',
      '--checkpoint=fast'
    );
    secondary(
      'pg_ctl',
      '-D',
      data,
      '-l',
      '/tmp/standby.log',
      '-o',
      '-c wal_receiver_timeout=5s -c wal_retrieve_retry_interval=500ms',
      '-w',
      'start'
    );
    return { standby, secondary };
  }
  const { standby, secondary } = clone('standby', b, 'origin-db');
  const reader = connect(`postgres://postgres:${password}@127.0.0.1:${port(standby, 5432)}/postgres`);
  const sync = async () =>
    (
      await master`select 1 from pg_stat_replication where application_name='mirror' and state='streaming' and sync_state='sync'`
    ).length === 1;
  await master`alter system set synchronous_standby_names='FIRST 1 (mirror)'`;
  await master`alter system set synchronous_commit='remote_apply'`;
  await master`select pg_reload_conf()`;
  await until(sync, '备用节点未进入同步状态');
  const source = endpoint(`127.0.0.1:${port(primary, 5432)}`),
    target = endpoint(`127.0.0.1:${port(standby, 5432)}`);
  const sql = connect(source),
    db = drizzle(sql);
  assert.equal((await sql`show synchronous_commit`)[0].synchronous_commit, 'remote_apply');
  const { tenant, buyer } = await fixture(db);
  const [{ sku }] = await sql`select sku from offers where tenant=${tenant}`;
  const token = await issueSession(db, tenant, buyer);
  const host = await native(source);
  const candidate = start(
    'candidate',
    b,
    image,
    [],
    { ...keys, DATABASE_URL: endpoint('standby') },
    publish(3100)
  );
  const promoted = `http://127.0.0.1:${port(candidate, 3100)}`;
  const linux = start(
    'linux',
    [b, a],
    image,
    [],
    { ...keys, DATABASE_URL: endpoint('primary') },
    publish(3100)
  );
  const live = `http://127.0.0.1:${port(linux, 3100)}`;
  await until(() => healthy(live), 'Linux API 未就绪');
  const response = await fetch(`${promoted}/readyz`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ready, false);
  const post = async (origin, path, body, expected = 200) => {
    const r = await fetch(`${origin}/api/orders${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const result = await r.json();
    if (expected === 503) assert.equal(r.headers.get('retry-after'), '2');
    assert.equal(r.status, expected, `${path} 返回 ${r.status} ${result.code ?? ''}`);
    return result;
  };
  const command = () => ({ requestId: randomUUID(), sku, expectedCents: '1290' });
  assert.equal((await post(promoted, '', command(), 503)).code, 'UNAVAILABLE');
  const edge = await entrance(b, host.origin, token);
  const one = command();
  const [{ id }, again] = await Promise.all([post(host.origin, '', one), post(live, '', one)]);
  assert.equal(again.id, id);
  // 中断单个 API 到数据库的路径，另一个主机继续处理相同命令。
  docker(['network', 'disconnect', a, linux]);
  await until(async () => !(await healthy(live)), '断链节点仍被判为可写');
  assert(await healthy(host.origin));
  if (edge.targets.length === 3) {
    await edge.selected(edge.targets[1]);
    const claim = await edge.send(`/api/orders/${id}/claim`, {});
    assert.equal(claim.node, edge.targets[1]);
    assert.equal(claim.data?.state, 'claimed');
    console.log('固定 TLS 入口已将交易转到宿主节点');
  } else assert.equal((await post(host.origin, `/${id}/claim`, {})).state, 'claimed');
  docker(['network', 'connect', a, linux]);
  await until(() => healthy(live), '网络恢复后 Linux API 未就绪');
  await edge.selected('linux:3100');
  await stop(host.child);
  assert.equal((await post(live, '', one)).id, id);
  console.log('宿主和 Linux 节点并发、网络隔离、重新接入及进程故障切换通过');

  // 复制断开时截获正在等待同步确认的交易，恢复后方可向调用方确认。
  docker(['network', 'disconnect', link, standby]);
  await until(async () => (await master`select 1 from pg_stat_replication`).length === 0, '主备链路未断开');
  assert.equal((await reader`select pg_is_in_recovery() as ro`)[0].ro, true);
  const two = command();
  let settled = false;
  const pending = post(live, '', two)
    .then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    .finally(() => {
      settled = true;
    });
  await until(
    async () =>
      (await master`select 1 from pg_stat_activity where wait_event='SyncRep' and usename='accthub_runtime'`)
        .length > 0,
    '未观察到同步提交等待',
    8
  );
  assert(!settled);
  docker(['network', 'connect', '--alias', 'standby', link, standby]);
  await until(sync, '复制重连失败');
  const answer = await pending;
  if (answer.error) throw answer.error;
  assert.equal((await post(live, '', two)).id, answer.value.id);
  assert.equal((await reader`select count(*)::int n from purchases`)[0].n, 2);
  console.log('主备分区期间没有提前确认订单，复制恢复后重放一致');
  // 在提升前停止入口和原主库，明确确认隔离，避免双写。仅在已追平后执行受控切换。
  const switchAt = Date.now();
  docker(['stop', '-t', '4', linux]);
  const [{ lsn }] = await master`select pg_current_wal_flush_lsn() as lsn`;
  await until(
    async () => (await reader`select pg_last_wal_replay_lsn()>=${lsn}::pg_lsn as ok`)[0].ok,
    '备库未追平'
  );
  docker(['stop', '-t', '5', primary]);
  assert.equal(docker(['inspect', '--format', '{{.State.Running}}', primary]), 'false');
  assert(!(await healthy(promoted)));
  secondary('pg_ctl', '-D', data, 'promote', '-w');
  await until(() => healthy(promoted), '提升后没有切换至可写');
  await edge.selected('candidate:3100');
  const switched = Date.now() - switchAt;
  assert.equal((await edge.send('/api/orders', two)).data?.id, answer.value.id);
  assert.equal((await post(promoted, `/${answer.value.id}/refund`, {})).state, 'refunded');
  // 保留已隔离的旧主库，从新主库重新建立同步副本。
  const rebuilt = clone('replacement', a, 'standby');
  const mirror = connect(endpoint(`127.0.0.1:${port(rebuilt.standby, 5432)}`));
  await reader`alter system set synchronous_standby_names='FIRST 1 (mirror)'`;
  await reader`alter system set synchronous_commit='remote_apply'`;
  await reader`select pg_reload_conf()`;
  await until(
    async () =>
      (
        await reader`select 1 from pg_stat_replication where application_name='mirror' and state='streaming' and sync_state='sync'`
      ).length === 1,
    '未能恢复同步冗余'
  );
  const back = await native(target);
  const three = command();
  const [x, y] = await Promise.all([post(back.origin, '', three), post(promoted, '', three)]);
  assert.equal(x.id, y.id);
  assert.equal((await post(back.origin, `/${x.id}/claim`, {})).state, 'claimed');
  const verify = connect(target),
    fresh = drizzle(verify);
  assert.equal((await verify`select count(*)::int n from purchases`)[0].n, 3);
  assert.equal((await verify`select available from offers`)[0].available, 1);
  assert.equal(await balance(fresh, tenant, `wallet:${buyer}`), 2420n);
  assert.equal(await balance(fresh, tenant, 'sales'), 2580n);
  assert.equal(await balance(fresh, tenant, 'unearned'), 0n);
  assert.equal(
    (await fresh.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' })).count,
    0
  );
  const worker = start('jobs', b, image, ['node', 'apps/jobs/main.ts'], {
    DATABASE_URL: endpoint('standby'),
  });
  await until(
    async () => (await verify`select count(*)::int n from purchase_timeline`)[0].n === 6,
    '任务未能恢复'
  );
  assert.equal(docker(['inspect', '--format', '{{.State.Running}}', worker]), 'true');
  assert.equal((await verify`show synchronous_commit`)[0].synchronous_commit, 'remote_apply');
  const [replica] = await mirror`select pg_is_in_recovery() as ro, count(*)::int n from purchase_timeline`;
  assert.deepEqual({ ...replica }, { ro: true, n: 6 });
  assert.equal(await balance(drizzle(mirror), tenant, 'sales'), 2580n);
  console.log('重建同步副本并核对交易、账本通过');
  console.log('隔离旧主库、提升备用库、原单重放及新交易通过，切换耗时（毫秒）', switched);
} finally {
  await Promise.allSettled([...nodes].map(stop));
  await Promise.allSettled(clients.map((sql) => sql.end({ timeout: 2 })));
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
