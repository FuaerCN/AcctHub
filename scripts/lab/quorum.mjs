import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { inspect } from '../../packages/finance/reconcile.ts';
import { issueSession } from '../../packages/identity/index.ts';
import { balance } from '../../packages/ledger/index.ts';
import { fixture } from '../store-fixture.ts';
import { build, cleanup, docker, image, keys, label, network, secret, start } from './docker.mjs';
import { entrance, port, publish, until } from './ingress.mjs';
import { checkWriter } from './writer-check.mjs';

const etcd = 'gcr.io/etcd-development/etcd:v3.6.7',
  patroni = `${label}:patroni`;
const password = secret(),
  runtime = secret(),
  replication = secret();
const databases = ['db1', 'db2', 'db3'];
const voters = ['vote1', 'vote2', 'vote3'];
const clients = [];
const dir = mkdtempSync(join(tmpdir(), 'acct-quorum-'));
let built = false;
// 使用正式 Compose 叠加配置，隔离工作站的配置及所有生产地址。
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(PATH|SystemRoot|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|DOCKER_CONFIG)$/i.test(
      k
    )
  )
);
const override = join(dir, 'lab.json'),
  empty = join(dir, 'empty');
function compose(...args) {
  return execFileSync(
    'docker',
    [
      'compose',
      '--progress',
      'quiet',
      '--env-file',
      empty,
      '-p',
      label,
      '-f',
      'compose.postgres.yaml',
      '-f',
      'compose.ha.yaml',
      '-f',
      override,
      ...args,
    ],
    {
      env: {
        ...env,
        ...keys,
        STORE_PASSWORD: password,
        STORE_RUNTIME_PASSWORD: runtime,
        STORE_PORT: '0',
        STORE_IMAGE: image,
      },
      encoding: 'utf8',
      timeout: 180000,
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  ).trim();
}
let deployed = false;
function deploy(storage) {
  writeFileSync(empty, '');
  writeFileSync(
    override,
    JSON.stringify({
      services: { db: { networks: ['default', 'storage'], ports: [{ target: 5432, host_ip: '127.0.0.1' }] } },
      networks: { storage: { external: true, name: storage } },
    })
  );
  deployed = true;
  compose('up', '--no-build', '--wait', '--wait-timeout', '120');
  return { gateway: compose('ps', '-q', 'db'), api: compose('ps', '-q', 'api') };
}
function connect(node, admin = false, database = 'postgres') {
  const sql = postgres({
    host: '127.0.0.1',
    port: port(node),
    database,
    username: admin ? 'postgres' : 'accthub_runtime',
    password: admin ? password : runtime,
    max: 1,
    connect_timeout: 2,
    onnotice: () => undefined,
  });
  clients.push(sql);
  return sql;
}
function cluster(control, storage) {
  const members = voters.map((name) => `${name}=http://${name}:2380`).join(',');
  const votes = voters.map((name) =>
    start(name, control, etcd, [
      '/usr/local/bin/etcd',
      '--name',
      name,
      '--data-dir',
      '/etcd-data',
      '--listen-client-urls',
      'http://0.0.0.0:2379',
      '--advertise-client-urls',
      `http://${name}:2379`,
      '--listen-peer-urls',
      'http://0.0.0.0:2380',
      '--initial-advertise-peer-urls',
      `http://${name}:2380`,
      '--initial-cluster',
      members,
      '--initial-cluster-token',
      label,
      '--log-level',
      'warn',
    ])
  );
  // 本机没有三台独立设备的硬件看门狗。仅实验副本关闭设备依赖。
  const config = join(dir, 'local.yml');
  writeFileSync(
    config,
    readFileSync('deploy/ha/patroni.yml', 'utf8').replace('mode: required', 'mode: "off"')
  );
  const nodes = databases.map((name) => {
    const id = start(
      name,
      storage,
      patroni,
      [],
      {
        PATRONI_NAME: name,
        PATRONI_ETCD3_HOSTS: voters.map((v) => `${v}:2379`).join(','),
        PATRONI_RESTAPI_CONNECT_ADDRESS: `${name}:8008`,
        PATRONI_POSTGRESQL_CONNECT_ADDRESS: `${name}:5432`,
        PATRONI_SUPERUSER_PASSWORD: password,
        PATRONI_REPLICATION_PASSWORD: replication,
        PATRONI_RESTAPI_USERNAME: 'controller',
        PATRONI_RESTAPI_PASSWORD: secret(),
      },
      [...publish(5432), '-v', `${config}:/etc/patroni.yml:ro`]
    );
    docker(['network', 'connect', control, id]);
    return { id, name, sql: connect(id, true) };
  });
  return { votes, nodes };
}
async function state({ id, name, sql }) {
  const node = { id, name, sql };
  try {
    const [row] = await node.sql`select not pg_is_in_recovery() as writer,
  (select count(*)::int from pg_stat_replication where state='streaming') as followers,
  (select count(*)::int from pg_stat_replication where sync_state='sync' and state='streaming') as mirrors,
  current_setting('synchronous_commit') as policy`;
    return { ...node, ...row };
  } catch {
    return { ...node, writer: false, offline: true };
  }
}
async function run() {
  await checkWriter(dir);
  build();
  docker(['build', '-q', '-t', patroni, 'deploy/ha']);
  built = true;
  const control = network('control'),
    storage = network('storage', true);
  const { votes, nodes } = cluster(control, storage);
  const snapshot = async () => {
    const rows = await Promise.all(nodes.map(state));
    assert(rows.filter((r) => r.writer).length <= 1, '观测到多个可写数据库');
    return rows;
  };
  const elected = async (count, old) => {
    const rows = await snapshot();
    return rows.find(
      (r) =>
        r.writer && r.id !== old && r.followers === count && r.mirrors === 1 && r.policy === 'remote_apply'
    );
  };
  const first = await until(() => elected(2), '未建立一主两从及同步提交');
  console.log('三票仲裁、一主两从及同步提交就绪', first.name);
  await first.sql`create database accthub`;
  const { gateway, api } = deploy(storage);
  const ping = connect(gateway, true);
  const writable = () =>
    ping`select not pg_is_in_recovery() as writable`.then(([r]) => r.writable).catch(() => false);
  await until(writable, '写入口不可用', 25);
  const sql = connect(gateway, false, 'accthub'),
    db = drizzle(sql);
  const { tenant, buyer } = await fixture(db);
  const token = await issueSession(db, tenant, buyer);
  const [{ sku }] = await sql`select sku from offers where tenant=${tenant}`;
  const origin = `http://127.0.0.1:${port(api, 3100)}`;
  const healthy = () =>
    fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2500) })
      .then((r) => r.ok)
      .catch(() => false);
  const buy = () => ({ requestId: randomUUID(), sku, expectedCents: '1290' });
  async function post(path, body, expected = 200) {
    const r = await fetch(`${origin}/api/orders${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    const data = await r.json();
    assert.equal(r.status, expected, data.code);
    return data;
  }
  await until(healthy, '应用未就绪');
  const one = buy();
  const initial = await post('', one);
  assert.equal(initial.state, 'reserved');

  // 单票失效仍能提交。恢复投票节点后仅切断旧主到控制面的连接，保留原有客户端会话。
  docker(['stop', '-t', '3', votes[0]]);
  assert.equal((await post(`/${initial.id}/claim`, {})).state, 'claimed');
  docker(['start', votes[0]]);
  // 保持一条旧主长连接，验证原连接确实被关闭。
  const watched = connect(gateway, false, 'accthub');
  const [{ pid }] = await watched`select pg_backend_pid() as pid`;
  const disconnected = watched
    .begin(async (tx) => {
      const changed =
        await tx`update offers set available=0 where tenant=${tenant} and sku=${sku} returning sku`;
      assert.equal(changed.length, 1);
      await tx`select pg_sleep(90)`;
    })
    .then(
      () => false,
      (e) => ['CONNECTION_CLOSED', 'ECONNRESET', '57P01', 'EPIPE'].includes(e.code)
    );
  await until(
    async () =>
      (await first.sql`select 1 from pg_stat_activity where pid=${pid} and wait_event='PgSleep'`).length ===
      1,
    '原写入通道未建立',
    10
  );
  const at = Date.now();
  docker(['network', 'disconnect', control, first.id]);
  const next = await until(() => elected(1, first.id), '失联旧主未被替换');
  await until(async () => (await writable()) && (await healthy()), '入口未指向新主');
  assert.equal((await post('', one)).id, initial.id);
  assert(!(await state(first)).writer);
  assert(await disconnected, '原主连接未被断开');
  assert.match(docker(['inspect', '--format', '{{.State.Running}}', first.id]), /^true$/);
  assert.equal(
    (await sql`select available from offers where tenant=${tenant}`)[0].available,
    2,
    '原连接上的未提交更改未撤回'
  );
  const two = buy();
  const second = await post('', two);
  console.log('旧主失去仲裁后停止写入，自动切换并完成新单', next.name, Date.now() - at, '毫秒');
  docker(['network', 'connect', control, first.id]);
  await until(() => elected(2), '旧主未作为从库重新加入');
  assert.equal((await state(first)).writer, false);
  // 停止两票，验证失去多数票后所有数据库停止接收写入。
  docker(['stop', '-t', '3', votes[1], votes[2]]);
  await until(
    async () => !(await snapshot()).some((r) => r.writer) && !(await writable()) && !(await healthy()),
    '失去多数票时未停止引流'
  );
  const three = buy();
  assert.equal((await post('', three, 503)).code, 'UNAVAILABLE');
  await wait(4000);
  assert(!(await snapshot()).some((r) => r.writer));
  console.log('失去两票时入口拒绝交易');
  docker(['start', votes[1], votes[2]]);
  const restored = await until(() => elected(2), '恢复多数票后未重建集群', 120);
  await until(async () => (await writable()) && (await healthy()), '恢复仲裁后应用不可用');
  assert.equal((await post('', two)).id, second.id);
  assert.equal((await post(`/${second.id}/refund`, {})).state, 'refunded');
  // 在同一个切换窗口停掉 A 站应用、写入口、当前主库及一个投票节点。
  const front = network('edge', true);
  const site = network('site-b', true);
  docker(['network', 'connect', '--alias', 'site-a', front, api]);
  const backup = start('writer-b', [storage, site], 'haproxy:3.2-alpine', [], {}, [
    ...publish(5432),
    '-v',
    `${resolve('deploy/ha/haproxy.cfg')}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
  ]);
  const other = connect(backup, false, 'accthub');
  await until(
    () => other`select not pg_is_in_recovery() as ok`.then(([row]) => row.ok).catch(() => false),
    'B 站写入口未就绪',
    30
  );
  const address = `postgres://accthub_runtime:${runtime}@writer-b/accthub`;
  start('site-b', [site, front], image, [], { ...keys, DATABASE_URL: address });
  const edge = await entrance(front, dir, ['site-a:3100', 'site-b:3100'], token);
  assert.equal((await edge.send('/api/orders', one)).data?.id, initial.id);
  const victims = [api, compose('ps', '-q', 'jobs'), gateway, restored.id, votes[0]];
  const stopped = Date.now();
  docker(['stop', '-t', '0', ...victims]);
  for (const id of victims) assert.equal(docker(['inspect', '--format', '{{.State.Running}}', id]), 'false');
  // 在尚未选出新主时启动任务进程，验证数据库暂不可达不会被当作密钥失配。
  const bg = start('jobs-b', site, image, ['node', 'apps/jobs/main.ts'], {
    STORE_MAIL_KEYS: keys.STORE_MAIL_KEYS,
    DATABASE_URL: address,
  });
  const survivor = await until(() => elected(1, restored.id), '主节点硬停后未重新选主');
  await edge.selected('site-b:3100');
  assert.equal(docker(['inspect', '--format', '{{.State.Running}}', bg]), 'true');
  async function recovered(body, path = '') {
    const response = await edge.send(`/api/orders${path}`, body);
    assert.equal(response.node, 'site-b:3100');
    assert.equal(response.status, 200);
    return response.data;
  }
  assert.equal((await recovered({}, `/${second.id}/refund`)).state, 'refunded');
  const [a, b] = await Promise.all([recovered(three), recovered(three)]);
  assert.equal(a.id, b.id);
  assert.equal((await recovered({}, `/${a.id}/claim`)).state, 'claimed');
  console.log(
    '整站及主库、一票同时下线，固定入口自动切至 B 站，退款重放及新单通过',
    survivor.name,
    Date.now() - stopped,
    '毫秒'
  );
  await until(
    async () => (await other`select count(*)::int n from purchase_timeline`)[0].n === 6,
    'B 站任务未追平'
  );
  docker(['start', votes[0], restored.id]);
  const recovering = nodes.find((node) => node.id === restored.id);
  recovering.sql = connect(restored.id, true);
  await until(() => elected(2), '硬停节点未重新加入', 120);
  docker(['start', gateway]);
  await until(
    () => docker(['inspect', '--format', '{{.State.Health.Status}}', gateway]) === 'healthy',
    '本地写入口未恢复'
  );
  docker(['start', api, victims[1]]);
  await edge.selected('site-a:3100');
  const replayed = await edge.send('/api/orders', three);
  assert.equal(replayed.data?.id, a.id);
  assert.equal(replayed.node, 'site-a:3100');
  const check = drizzle(other);
  assert.equal((await other`select count(*)::int n from purchases`)[0].n, 3);
  assert.equal((await other`select available from offers where tenant=${tenant}`)[0].available, 1);
  assert.equal(await balance(check, tenant, 'sales'), 2580n);
  assert.equal(await balance(check, tenant, `wallet:${buyer}`), 2420n);
  assert.equal(
    (await check.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' })).count,
    0
  );
  for (const node of nodes) {
    const copy = connect(node.id, true, 'accthub');
    await until(
      async () => (await copy`select count(*)::int n from purchase_timeline`)[0].n === 6,
      '副本未追平'
    );
    assert.equal((await state(node)).writer, node.id === survivor.id);
  }
  console.log('恢复仲裁后交易重放、三库时间线、库存与账本核对通过');
}
try {
  await run();
} catch (e) {
  if (deployed) console.error(compose('logs', '--tail', '4', 'db', 'api'));
  for (const name of databases) {
    try {
      console.error(name, docker(['logs', '--tail', '5', `${label}-${name}`]));
    } catch {
      /* 容器可能尚未创建。 */
    }
  }
  throw e;
} finally {
  await Promise.allSettled(clients.map((sql) => sql.end({ timeout: 1 })));
  try {
    try {
      if (deployed) compose('down', '-v', '-t', '3');
    } finally {
      cleanup();
    }
    if (built) docker(['image', 'rm', patroni]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
