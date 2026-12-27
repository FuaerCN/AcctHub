import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { build, cleanup, docker, image, keys, label, network, ready, secret, start } from './docker.mjs';

const all = ['payments', 'chain', 'supply', 'settlement'];
const modules = process.argv.length > 2 ? process.argv.slice(2) : all;
assert(modules.every((name) => all.includes(name)) && new Set(modules).size === modules.length);
const dir = mkdtempSync(join(tmpdir(), label));
const certs = join(dir, 'trust');
const bind = ['-v', `${resolve('scripts/lab')}:/app/scripts/lab:ro`];
const trust = ['-v', `${certs}:/trust:ro`];
const ca = { NODE_EXTRA_CA_CERTS: '/trust/root.crt' };
const dbPassword = secret(),
  runtime = secret();
const shared = {
  DATABASE_URL: `postgres://accthub_runtime:${runtime}@db:5432/postgres`,
  STORE_ORIGIN: 'https://main.test',
  ...keys,
};
const services = [];
try {
  mkdirSync(certs);
  build();
  const backend = network('data'),
    front = network('gateway');
  const db = start('db', backend, 'postgres:16-alpine', [], { POSTGRES_PASSWORD: dbPassword }, [
    '--tmpfs',
    '/var/lib/postgresql/data',
  ]);
  await ready(db);
  start(
    'migrate',
    backend,
    image,
    ['node', 'scripts/pg-migrate.mjs'],
    { DATABASE_URL: `postgres://postgres:${dbPassword}@db:5432/postgres`, STORE_RUNTIME_PASSWORD: runtime },
    [],
    false
  );
  const output = start(
    'setup',
    backend,
    image,
    ['node', 'scripts/lab/drive.mjs', 'configure', ...modules],
    {
      ...shared,
      ...(modules.includes('settlement')
        ? { LAB_SEED_URL: `postgres://postgres:${dbPassword}@db:5432/postgres` }
        : {}),
    },
    bind,
    false
  );
  const specs = JSON.parse(
    output
      .split('\n')
      .find((line) => line.startsWith('LAB_CONFIG='))
      .slice(11)
  );
  const hosts = new Set(['main.test']);
  let config =
    '{\n admin off\n local_certs\n auto_https disable_redirects\n}\nhttps://main.test {\n reverse_proxy api:3100\n}\n';
  for (const [name, spec] of Object.entries(specs)) {
    for (const [key, value] of Object.entries(spec.env)) {
      assert(
        /^(STATEMENT_|PAYOUT_|STRIPE_|ALIPAY_|EPAY_|USDT_|COINGECKO_|UPSTREAM_)[A-Z_]+$/.test(key) &&
          typeof value === 'string' &&
          !(key in shared),
        `配置冲突 ${key}`
      );
      shared[key] = value;
    }
    for (const host of spec.hosts) {
      assert(/^[a-z0-9.-]+$/.test(host) && !hosts.has(host));
      hosts.add(host);
      config += `https://${host} {\n reverse_proxy ${name}:3200\n}\n`;
    }
  }
  const file = join(dir, 'Caddyfile');
  writeFileSync(file, config);
  const edge = start('edge', front, 'caddy:2-alpine', [], {}, [
    '-v',
    `${file}:/etc/caddy/Caddyfile:ro`,
    ...[...hosts].flatMap((h) => ['--network-alias', h]),
  ]);
  services.push(edge);
  for (let i = 0; ; i++) {
    try {
      const pem = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(pem.includes('BEGIN CERTIFICATE'));
      writeFileSync(join(certs, 'root.crt'), pem);
      break;
    } catch (e) {
      if (i >= 20) throw e;
      await wait(500);
    }
  }
  for (const [name, { config }] of Object.entries(specs)) {
    services.push(
      start(
        name,
        front,
        image,
        ['node', 'scripts/lab/service.mjs', name],
        { ...ca, PROVIDER_CONFIG: JSON.stringify(config) },
        [...bind, ...trust]
      )
    );
  }
  for (const name of ['api', 'jobs', 'driver']) {
    const args =
      name === 'driver' ? ['node', '-e', 'setInterval(()=>{},60000)'] : ['node', `apps/${name}/main.ts`];
    const id = start(
      name,
      [backend, front],
      image,
      args,
      { ...shared, ...ca, ...(name === 'driver' ? { LAB_SCENARIOS: JSON.stringify(specs) } : {}) },
      name === 'driver' ? [...bind, ...trust] : trust
    );
    services.push(id);
    if (name === 'driver')
      console.log(docker(['exec', id, 'node', 'scripts/lab/drive.mjs', 'verify', ...modules]));
  }
  for (const id of services) assert.equal(docker(['inspect', '--format', '{{.State.Running}}', id]), 'true');
} catch (e) {
  for (const id of services) console.error(id, docker(['logs', '--tail', '6', id]));
  throw e;
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
