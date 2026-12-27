import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { caddyfile } from '../store-edge.mjs';
import { cleanup, docker, network, start } from './docker.mjs';

const dir = mkdtempSync(join(tmpdir(), 'acct-acme-'));
function mount(name, content, target) {
  const path = join(dir, name);
  writeFileSync(path, content);
  return ['-v', `${path}:${target}:ro`];
}
try {
  const net = network('certificates');
  const host = 'shop.example.org';
  const ca = start(
    'pebble',
    net,
    'ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef',
    ['-config', '/lab.json'],
    { PEBBLE_VA_NOSLEEP: '1' },
    mount(
      'lab.json',
      JSON.stringify({
        pebble: {
          listenAddress: '0.0.0.0:14000',
          managementListenAddress: '0.0.0.0:15000',
          certificate: 'test/certs/localhost/cert.pem',
          privateKey: 'test/certs/localhost/key.pem',
          httpPort: 80,
          tlsPort: 443,
          profiles: { default: { description: '短周期证书', validityPeriod: 90 } },
        },
      }),
      '/lab.json'
    )
  );
  const root = join(dir, 'pebble.pem');
  docker(['cp', `${ca}:/test/certs/pebble.minica.pem`, root]);
  start(
    'api',
    net,
    'caddy:2-alpine',
    [],
    {},
    mount('origin', ':3100 {\n respond /readyz "ok"\n}\n', '/etc/caddy/Caddyfile')
  );
  // 仅替换签发机构和扫描周期。域名验证、SNI 及正式反代规则保持开启。
  const config = caddyfile({ STORE_ORIGIN: `https://${host}` }).replace(
    'admin off',
    `admin off
  acme_ca https://pebble:14000/dir
  acme_ca_root /pebble.pem
  renew_interval 3s`
  );
  start('edge', net, 'caddy:2-alpine', [], {}, [
    ...mount('edge', config, '/etc/caddy/Caddyfile'),
    '-v',
    `${root}:/pebble.pem:ro`,
    '--network-alias',
    host,
  ]);
  console.log(
    start(
      'probe',
      net,
      'node:24.19.0-bookworm-slim',
      ['node', '/check.mjs'],
      {},
      ['-v', `${resolve('scripts/lab/acme-check.mjs')}:/check.mjs:ro`, '-v', `${root}:/pebble.pem:ro`],
      false
    )
  );
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
