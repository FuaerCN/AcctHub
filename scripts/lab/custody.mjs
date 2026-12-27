import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { build, cleanup, docker, image, label, network, ready, secret, start } from './docker.mjs';

const bind = ['-v', `${resolve('scripts/lab')}:/app/scripts/lab:ro`];
const keys = ['card', 'mfa', 'mail'];
const generate = () => Object.fromEntries(keys.map((k) => [k, secret()]));
export async function createVault(directory) {
  const net = network('custodian'),
    token = secret(),
    control = secret();
  start(
    'simulator',
    net,
    image,
    ['node', 'scripts/lab/service.mjs', 'custody-vault'],
    { PROVIDER_CONFIG: JSON.stringify({ one: generate(), two: generate(), token, control }) },
    bind
  );
  const file = join(directory, 'Vaultfile');
  writeFileSync(
    file,
    '{\n admin off\n local_certs\n auto_https disable_redirects\n}\nhttps://vault.lab.test {\n reverse_proxy simulator:3200\n}\n'
  );
  const edge = start('key-edge', net, 'caddy:2-alpine', [], {}, [
    '-v',
    `${file}:/etc/caddy/Caddyfile:ro`,
    '--network-alias',
    'vault.lab.test',
  ]);
  for (let i = 0; ; i++) {
    try {
      const pem = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(pem.includes('BEGIN CERTIFICATE'));
      writeFileSync(join(directory, 'ca.pem'), pem);
      break;
    } catch (error) {
      if (i > 20) throw error;
      await wait(500);
    }
  }
  return {
    attach: (target) => docker(['network', 'connect', '--alias', 'vault.lab.test', target, edge]),
    env: { NODE_EXTRA_CA_CERTS: '/trust/ca.pem', LAB_TOKEN: token, LAB_CONTROL: control },
    flags: [...bind, '-v', `${join(directory, 'ca.pem')}:/trust/ca.pem:ro`, '--tmpfs', '/tmp:mode=1777'],
  };
}
if (import.meta.main) {
  const directory = mkdtempSync(join(tmpdir(), label));
  const password = secret(),
    runtime = secret();
  try {
    build();
    const net = network('custody');
    const db = start('db', net, 'postgres:16-alpine', [], { POSTGRES_PASSWORD: password }, [
      '--tmpfs',
      '/var/lib/postgresql/data',
    ]);
    await ready(db);
    start(
      'migration',
      net,
      image,
      ['node', 'scripts/pg-migrate.mjs'],
      { DATABASE_URL: `postgres://postgres:${password}@db:5432/postgres`, STORE_RUNTIME_PASSWORD: runtime },
      [],
      false
    );
    const vault = await createVault(directory);
    vault.attach(net);
    console.log(
      start(
        'driver',
        net,
        image,
        ['node', 'scripts/lab/custody-driver.mjs'],
        {
          DATABASE_URL: `postgres://accthub_runtime:${runtime}@db:5432/postgres`,
          ...vault.env,
        },
        vault.flags,
        false
      )
    );
  } finally {
    try {
      cleanup();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
