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
const freeze = process.argv[2] === '--watchdog';
function device(name, local) {
  const watcher = start(`watch-${name}`, local, 'node:24.19.0-bookworm-slim', ['node', '/device.mjs'], {}, [
    // 共享命名空间里的孤儿进程由 init 回收，避免旧主停止后仍占用进程号。
    '--init',
    '-v',
    '/watch',
    '-v',
    `${resolve('scripts/lab/watchdog-device.mjs')}:/device.mjs:ro`,
  ]);
  return ['--pid', `container:${watcher}`, '--volumes-from', watcher];
}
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
function deploy(storage, first) {
  // A 站写入口始终通过站内地址探测旧主，跨站数据网断开时仍可观察其降级。
  const lan = JSON.parse(docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', first.id]))[
    first.local
  ];
  writeFileSync(empty, '');
  writeFileSync(
    override,
    JSON.stringify({
      services: {
        db: {
          networks: ['default', 'storage', 'local'],
          extra_hosts: { [first.name]: lan.IPAddress },
          ports: [{ target: 5432, host_ip: '127.0.0.1' }],
        },
      },
      networks: { local: { external: true, name: first.local }, storage: { external: true, name: storage } },
    })
  );
  deployed = true;
  compose('up', '--no-build', '--wait', '--wait-timeout', '120');
  return { gateway: compose('ps', '-q', 'db'), api: compose('ps', '-q', 'api') };
}
function connect(node, admin = false, database = 'postgres') {
  const sql = postgres({
    connection: { 'accthub.tenant': 'system' },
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
  // 冻结演练仅替换设备驱动，仍由真实 Patroni 决定启停、超时和喂狗。
  const config = join(dir, 'local.yml');
  writeFileSync(
    config,
    readFileSync('deploy/ha/patroni.yml', 'utf8').replace(
      'mode: required',
      freeze ? 'mode: required\n  driver: testing\n  device: /watch/device' : 'mode: "off"'
    )
  );
  const nodes = databases.map((name) => {
    const local = network(`lan-${name}`, true);
    const id = start(
      name,
      [local, storage],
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
      [...publish(5432), '-v', `${config}:/etc/patroni.yml:ro`, ...(freeze ? device(name, local) : [])]
    );
    docker(['network', 'connect', control, id]);
    return { id, name, local, sql: connect(id, true) };
  });
  return { votes, nodes };
}
async function state(node) {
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
// 单条语句在同一快照内按主键排序，保留 bigint、微秒时间和凭证原文做精确比较。
async function facts(sql) {
  const [row] = await sql`SELECT jsonb_build_object(
   'orders',(SELECT jsonb_agg(p ORDER BY id) FROM purchases p),
   'stock',(SELECT jsonb_agg(o ORDER BY tenant,sku) FROM offers o),
   'jobs',(SELECT jsonb_agg(j ORDER BY tenant,job_key) FROM jobs j),
   'timeline',(SELECT jsonb_agg(t ORDER BY order_id,state) FROM purchase_timeline t),
   'entries',(SELECT jsonb_agg(e ORDER BY tenant,event) FROM ledger_entries e),
   'balances',(SELECT jsonb_agg(b ORDER BY tenant,account) FROM ledger_balances b)
  )::text AS records`;
  return row.records;
}
async function verifyCopies(nodes, source, leader) {
  const expected = await facts(source);
  for (const node of nodes) {
    const copy = connect(node.id, true, 'accthub');
    await until(async () => (await facts(copy)) === expected, `${node.name} 的业务数据未追平`, 45);
    const role = await state({ ...node, sql: copy });
    assert(!role.offline);
    assert.equal(role.writer, node.id === leader.id);
  }
  console.log('三库订单、库存、任务、时间线、凭证及余额逐项一致');
}
async function run() {
  await checkWriter(dir);
  build();
  docker(['build', '-q', '-t', patroni, 'deploy/ha']);
  built = true;
  const control = network('control'),
    storage = network('storage');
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
  const { gateway, api } = deploy(storage, first);
  let ping = connect(gateway, true);
  const writable = () =>
    ping`select not pg_is_in_recovery() as writable`.then(([r]) => r.writable).catch(() => false);
  await until(writable, '写入口不可用', 25);
  const sql = connect(gateway, false, 'accthub'),
    db = drizzle(sql);
  const { tenant, buyer } = await fixture(db);
  const token = await issueSession(db, tenant, buyer);
  const [{ sku }] = await sql`select sku from offers where tenant=${tenant}`;
  // 接入第二个外部网络可能重分配回环端口。先完成接网，再固定直连探针地址。
  const front = freeze ? undefined : network('edge', true);
  if (front) docker(['network', 'connect', '--alias', 'site-a', front, api]);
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
  if (freeze) {
    const watcher = `${label}-watch-${first.name}`;
    assert.match(docker(['logs', watcher]), /已设定设备超时秒数 10/);
    const open = connect(first.id, true, 'accthub');
    await open`begin`;
    await open`update offers set available=0 where tenant=${tenant}`;
    const began = performance.now();
    docker(['kill', '--signal=STOP', first.id]);
    assert.equal((await open`select pg_is_in_recovery() as standby`)[0].standby, false);
    await until(
      async () => {
        const rows = await snapshot();
        assert(!rows.some((r) => r.writer && r.id !== first.id), '旧主隔离前已有新写节点');
        return docker(['inspect', '--format', '{{.State.Status}}', first.id]) === 'exited';
      },
      '旧主未断机',
      18
    );
    const fenced = Math.round(performance.now() - began);
    assert.equal(docker(['inspect', '--format', '{{.State.ExitCode}}', watcher]), '42');
    await assert.rejects(open`select 1`);
    const next = await until(() => elected(1, first.id), '隔离后没有新主');
    await until(healthy, '写入口未恢复');
    assert.equal((await post('', one)).id, initial.id);
    assert.equal((await post(`/${initial.id}/claim`, {})).state, 'claimed');
    assert.equal((await sql`select available from offers where tenant=${tenant}`)[0].available, 2);
    console.log(
      '主控冻结后设备断机、同步接管与重放通过',
      fenced,
      Math.round(performance.now() - began),
      '毫秒'
    );
    docker(['start', watcher]);
    docker(['start', first.id]);
    nodes.find((n) => n.id === first.id).sql = connect(first.id, true);
    await until(() => elected(2), '隔离节点未追平', 120);
    await until(
      async () => (await sql`select count(*)::int n from purchase_timeline`)[0].n === 2,
      '任务未完成'
    );
    await verifyCopies(nodes, sql, next);
    assert.equal(
      (await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' })).count,
      0
    );
    return;
  }

  const site = network('site-b', true);
  const backup = start('writer-b', [site, storage], 'haproxy:3.2-alpine', [], {}, [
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
  const bg = start('jobs-b', site, image, ['node', 'apps/jobs/main.ts'], {
    STORE_MAIL_KEYS: keys.STORE_MAIL_KEYS,
    DATABASE_URL: address,
  });
  const edge = await entrance(front, dir, ['site-a:3100', 'site-b:3100'], token);
  assert.equal((await edge.send('/api/orders', one)).data?.id, initial.id);
  // 单票失效仍能提交。恢复后，站内网保留旧主、投票节点和本地写入口。
  docker(['network', 'connect', '--alias', voters[0], first.local, votes[0]]);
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
  docker(['network', 'disconnect', storage, gateway]);
  docker(['network', 'disconnect', storage, first.id]);
  docker(['network', 'disconnect', control, votes[0]]);
  docker(['network', 'disconnect', control, first.id]);
  // Docker 在改变网络端点时可能重分配宿主随机端口，探针必须重新解析映射。
  const former = nodes.find((n) => n.id === first.id);
  former.sql = connect(first.id, true);
  ping = connect(gateway, true);
  const next = await until(() => elected(1, first.id), '失联旧主未被替换');
  await edge.selected('site-b:3100');
  assert.equal((await edge.send('/api/orders', one)).data?.id, initial.id);
  await until(async () => !(await writable()) && !(await healthy()), '少数派仍接受流量');
  const two = buy();
  assert.equal((await post('', two, 503)).code, 'UNAVAILABLE');
  for (const id of [api, gateway, first.id, votes[0], compose('ps', '-q', 'jobs')]) {
    assert.equal(docker(['inspect', '--format', '{{.State.Running}}', id]), 'true');
  }
  const role = JSON.parse(
    docker([
      'exec',
      first.id,
      'python3',
      '-c',
      `import json,subprocess,urllib.request
role=json.load(urllib.request.urlopen('http://127.0.0.1:8008/patroni',timeout=3))
role['probe']=subprocess.run(['pg_isready','-q','-h','127.0.0.1','-t','2']).returncode
print(json.dumps(role))`,
    ])
  );
  // Patroni 在数据库拒绝连接后可能仍处在停止阶段，必须核实本地数据库探针。
  const isolated = await state(former);
  assert.ok(
    (!isolated.offline && !isolated.writer && role.role === 'replica') ||
      (isolated.offline && [1, 2].includes(role.probe) && ['stopping', 'stopped'].includes(role.state)),
    `旧主仍可能接受写入 ${role.role} ${role.state} ${role.probe}`
  );
  assert(await disconnected, '原主连接未被断开');
  assert.match(docker(['inspect', '--format', '{{.State.Running}}', first.id]), /^true$/);
  assert.equal(
    (await other`select available from offers where tenant=${tenant}`)[0].available,
    2,
    '原连接上的未提交更改未撤回'
  );
  assert.equal((await other`select count(*)::int n from purchases`)[0].n, 1);
  const [created, retry] = await Promise.all([edge.send('/api/orders', two), edge.send('/api/orders', two)]);
  assert.equal(created.node, 'site-b:3100');
  assert.equal(created.status, 200);
  const second = created.data;
  assert.equal(retry.data?.id, second.id);
  assert.equal((await post('', two, 503)).code, 'UNAVAILABLE');
  await until(
    async () =>
      (await other`SELECT 1 FROM purchase_timeline WHERE order_id=${second.id} AND state='reserved'`)
        .length === 1,
    'B 站任务未接管',
    20
  );
  console.log(
    '整站分区时旧主与单票仍在运行，A 站拒写，B 站双票接管并完成新单',
    next.name,
    Date.now() - at,
    '毫秒'
  );
  docker(['network', 'connect', '--alias', first.name, storage, first.id]);
  docker(['network', 'connect', storage, gateway]);
  docker(['network', 'connect', '--alias', voters[0], control, votes[0]]);
  docker(['network', 'connect', control, first.id]);
  former.sql = connect(first.id, true);
  ping = connect(gateway, true);
  await until(() => elected(2), '旧主未作为从库重新加入');
  assert.equal((await state(former)).writer, false);
  await edge.selected('site-a:3100');
  assert.equal((await post('', two)).id, second.id);
  await verifyCopies(nodes, other, next);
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
  docker(['stop', '-t', '3', bg]);
  const victims = [api, compose('ps', '-q', 'jobs'), gateway, restored.id, votes[0]];
  const stopped = Date.now();
  docker(['stop', '-t', '0', ...victims]);
  for (const id of victims) assert.equal(docker(['inspect', '--format', '{{.State.Running}}', id]), 'false');
  // 在尚未选出新主时启动任务进程，验证数据库暂不可达不会被当作密钥失配。
  docker(['start', bg]);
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
  await verifyCopies(nodes, other, survivor);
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
