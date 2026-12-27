import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { build, cleanup, docker, image, label, network, ready, secret, start } from './docker.mjs';

const directory = mkdtempSync(join(tmpdir(), label));
const password = secret(),
  runtime = secret();
const vaultImage = process.env.CUSTODY_VAULT_IMAGE || 'hashicorp/vault:1.20.4';
const driver = `${label}:custody`;
let built = false;
try {
  build();
  docker([
    'build',
    '-q',
    '-t',
    driver,
    '--build-arg',
    `BASE=${image}`,
    '--target',
    'lab',
    '-f',
    'scripts/key-custody.Dockerfile',
    '.',
  ]);
  built = true;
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
  const isolated = network('vault');
  start(
    'custodian',
    isolated,
    vaultImage,
    ['server'],
    {
      VAULT_LOCAL_CONFIG: JSON.stringify({
        disable_mlock: true,
        storage: { file: { path: '/tmp/vault' } },
        listener: { tcp: { address: '0.0.0.0:8200', tls_disable: 1 } },
        api_addr: 'https://vault.lab.test',
      }),
    },
    ['--tmpfs', '/tmp:mode=1777', '--tmpfs', '/vault/config:mode=1777']
  );
  const file = join(directory, 'Caddyfile');
  writeFileSync(
    file,
    '{\n admin off\n local_certs\n auto_https disable_redirects\n}\nhttps://vault.lab.test {\n reverse_proxy custodian:8200\n}\n'
  );
  const edge = start('key-edge', isolated, 'caddy:2-alpine', [], {}, [
    '-v',
    `${file}:/etc/caddy/Caddyfile:ro`,
  ]);
  docker(['network', 'connect', '--alias', 'vault.lab.test', net, edge]);
  // 宿主临时目录仅属主可访问。只挂载公开根证书，容器内的 node 用户无需遍历宿主目录。
  const ca = join(directory, 'ca.pem');
  for (let i = 0; ; i++) {
    try {
      const pem = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(pem.includes('BEGIN CERTIFICATE'));
      writeFileSync(ca, pem, { mode: 0o644 });
      break;
    } catch (error) {
      if (i > 20) throw error;
      await wait(500);
    }
  }
  console.log(
    start(
      'driver',
      net,
      driver,
      ['node', 'scripts/lab/custody-real-driver.mjs'],
      {
        DATABASE_URL: `postgres://accthub_runtime:${runtime}@db:5432/postgres`,
        NODE_EXTRA_CA_CERTS: '/trust.crt',
      },
      [
        '-v',
        `${resolve('scripts/lab')}:/app/scripts/lab:ro`,
        '-v',
        `${ca}:/trust.crt:ro`,
        '--tmpfs',
        '/tmp:mode=1777',
      ],
      false
    )
  );
} finally {
  try {
    cleanup();
  } finally {
    if (built) docker(['image', 'rm', driver]);
    rmSync(directory, { recursive: true, force: true });
  }
}
