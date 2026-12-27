import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { caddyfile } from '../store-edge.mjs';
import { build, cleanup, docker, image, keys, network, ready, secret, start } from './docker.mjs';

const dir = mkdtempSync(join(tmpdir(), 'acct-regions-'));
const password = secret(),
  runtime = secret();
const env = { DATABASE_URL: `postgres://accthub_runtime:${runtime}@db/postgres` };
const origin = 'https://regions.test';
function caddy(name, net, config, flags = []) {
  const path = join(dir, name);
  writeFileSync(path, config);
  return start(name, net, 'caddy:2-alpine', [], {}, ['-v', `${path}:/etc/caddy/Caddyfile:ro`, ...flags]);
}
function site(name, net, front, db) {
  docker(['network', 'connect', '--alias', 'db', net, db]);
  const api = start(`api-${name}`, net, image, [], { ...env, ...keys });
  const jobs = start(`jobs-${name}`, net, image, ['node', 'apps/jobs/main.ts'], {
    ...env,
    STORE_MAIL_KEYS: keys.STORE_MAIL_KEYS,
  });
  const edge = caddy(
    `site-${name}`,
    [front, net],
    `{
 admin off
}
:8080 {
 reverse_proxy api-${name}:3100 {
  header_down X-Lab-Site ${name}
 }
}
`
  );
  return { api, jobs, edge };
}
const running = (id) => docker(['inspect', '--format', '{{.State.Running}}', id]) === 'true';
function outage(site) {
  const ids = Object.values(site);
  docker(['kill', ...ids]);
  for (const id of ids) assert(!running(id), `未停止 ${id}`);
}
async function phase(driver, marker, timeout = 35) {
  const end = Date.now() + timeout * 1000;
  while (Date.now() < end) {
    const active = running(driver);
    if (docker(['logs', driver]).split(/\r?\n/).includes(marker)) return;
    if (!active) break;
    await wait(250);
  }
  throw new Error(`未观察到阶段 ${marker}`);
}

let driver;
try {
  build();
  const front = network('traffic'),
    data = network('verify');
  const db = start('db', data, 'postgres:16-alpine', [], { POSTGRES_PASSWORD: password }, [
    '--tmpfs',
    '/var/lib/postgresql/data',
  ]);
  await ready(db);
  start(
    'migrate',
    data,
    image,
    ['node', 'scripts/pg-migrate.mjs'],
    {
      DATABASE_URL: `postgres://postgres:${password}@db/postgres`,
      STORE_RUNTIME_PASSWORD: runtime,
    },
    [],
    false
  );
  const a = site('a', network('site-a'), front, db);
  const b = site('b', network('site-b'), front, db);
  const route = caddyfile({
    STORE_ORIGIN: origin,
    STORE_API_NODES: JSON.stringify(['site-a:8080', 'site-b:8080']),
  }).replace('admin off', 'admin off\n  local_certs');
  const gateway = caddy('gateway', front, route, ['--network-alias', 'regions.test']);
  const trust = join(dir, 'root.crt');
  for (let attempt = 0; ; attempt++) {
    try {
      const pem = docker(['exec', gateway, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(pem.includes('BEGIN CERTIFICATE'));
      writeFileSync(trust, pem);
      break;
    } catch (error) {
      if (attempt >= 30) throw error;
      await wait(300);
    }
  }
  // 仅在首笔订单领取时暂停 B 的消费者，确保由 A 获取首代租约。
  docker(['pause', b.jobs]);
  driver = start(
    'driver',
    [front, data],
    image,
    ['node', 'scripts/lab/regions-drive.mjs'],
    {
      ...env,
      STORE_ORIGIN: origin,
      NODE_EXTRA_CA_CERTS: '/trust.crt',
    },
    [
      '-v',
      `${trust}:/trust.crt:ro`,
      '-v',
      `${resolve('scripts/lab/regions-drive.mjs')}:/app/scripts/lab/regions-drive.mjs:ro`,
      '-v',
      `${resolve('scripts/store-fixture.ts')}:/app/scripts/store-fixture.ts:ro`,
    ]
  );
  await phase(driver, '已观察到 A 持有租约');
  docker(['unpause', b.jobs]);
  outage(a);
  await phase(driver, 'B 已完成接管', 95);
  docker(['start', a.api, a.jobs, a.edge]);
  await phase(driver, '流量已返回 A');
  outage(b);
  docker(['exec', driver, 'touch', '/tmp/b-stopped']);
  await phase(driver, '已完成核验');
  assert.equal(docker(['wait', driver]), '0');
  for (const id of [gateway, db, ...Object.values(a)]) assert(running(id));
  console.log(docker(['logs', driver]));
} catch (error) {
  if (driver) console.error(docker(['logs', driver]));
  throw error;
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
