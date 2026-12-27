import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createVault } from './custody.mjs';
import { build, cleanup, docker, image, label, network, ready, secret, start } from './docker.mjs';

const dir = mkdtempSync(join(tmpdir(), label));
const bind = ['-v', `${resolve('scripts/lab')}:/app/scripts/lab:ro`];
const token = secret(),
  reader = secret(),
  policy = secret(),
  key = secret();
async function cluster(name, provider) {
  const net = network(name),
    password = secret(),
    runtime = secret();
  const id = start(name, net, 'postgres:16-alpine', [], { POSTGRES_PASSWORD: password }, [
    '--tmpfs',
    '/var/lib/postgresql/data',
  ]);
  await ready(id);
  provider.attach(net);
  const migrate = () =>
    start(
      `migrate-${name}`,
      net,
      image,
      ['node', 'scripts/pg-migrate.mjs'],
      { DATABASE_URL: `postgres://postgres:${password}@${name}/postgres`, STORE_RUNTIME_PASSWORD: runtime },
      [],
      false
    );
  const check = (mode) =>
    start(
      `check-${name}`,
      net,
      image,
      ['node', 'scripts/lab/archive-fixture.mjs', mode],
      { DATABASE_URL: `postgres://accthub_runtime:${runtime}@${name}/postgres`, ...provider.env },
      provider.flags,
      false
    );
  return { id, migrate, check };
}
try {
  build();
  const storage = network('vault'),
    local = network('loopback', true);
  const vault = start(
    'vault',
    storage,
    image,
    ['node', 'scripts/lab/archive-store.mjs'],
    { ARCHIVE_TOKEN: token, ARCHIVE_READER: reader, ARCHIVE_POLICY: policy },
    bind
  );
  const caddy = join(dir, 'Caddyfile');
  writeFileSync(
    caddy,
    '{\n admin off\n auto_https disable_redirects\n}\nhttps://localhost {\n tls internal\n reverse_proxy vault:3200\n}\n'
  );
  const edge = start('edge', [local, storage], 'caddy:2-alpine', [], {}, [
    '-v',
    `${caddy}:/etc/caddy/Caddyfile:ro`,
    '-p',
    '127.0.0.1::443',
  ]);
  const provider = await createVault(dir);
  const source = await cluster('source', provider);
  source.migrate();
  const before = source.check('seed');
  const ca = join(dir, 'root.crt');
  for (let i = 0; ; i++) {
    try {
      const cert = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(cert.includes('BEGIN CERTIFICATE'));
      writeFileSync(ca, cert);
      break;
    } catch {
      if (i > 10) throw new Error('实验归档证书未就绪');
      await wait(500);
    }
  }
  const port = docker(['port', edge, '443/tcp']).split(':').at(-1);
  function cli(container, args, expected, days = 3650) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        /^(PATH|SystemRoot|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|DOCKER_CONFIG)$/i.test(
          k
        )
      )
    );
    Object.assign(env, {
      BACKUP_ENDPOINT: `https://localhost:${port}/objects`,
      NODE_EXTRA_CA_CERTS: ca,
      BACKUP_TOKEN: args[0] === 'push' ? token : reader,
      ...(args[0] === 'verify' ? {} : { BACKUP_KEY: key }),
      BACKUP_RETENTION_DAYS: String(days),
      PGDATABASE: 'postgres',
      PGUSER: 'postgres',
      BACKUP_PG_CONTAINER: container,
    });
    const run = spawnSync(process.execPath, ['--max-old-space-size=128', 'scripts/backup.mjs', ...args], {
      env,
      encoding: 'utf8',
      timeout: 120000,
    });
    assert.equal(run.status, expected ? 1 : 0, run.stderr);
    if (expected) {
      assert.match(run.stderr, expected);
      return;
    }
    return JSON.parse(run.stdout);
  }
  const started = Date.now();
  const short = cli(source.id, ['push'], undefined, 30);
  const backup = cli(source.id, ['push']);
  assert.ok(Date.parse(backup.retainUntil) >= started + 3650 * 86400000);
  const verify = ['verify', backup.id, backup.sha256, backup.retainUntil];
  assert.ok(cli(source.id, verify).verified);
  cli(source.id, ['verify', short.id, short.sha256, backup.retainUntil], /保留期不足/);
  assert.match(backup.sha256, /^[a-f0-9]{64}$/);
  console.log('异地归档写入并回读校验通过，字节数', backup.bytes);
  docker(['stop', '-t', '5', source.id]);
  assert.equal(docker(['inspect', '--format', '{{.State.Running}}', source.id]), 'false');
  docker(['restart', '-t', '2', vault]);
  const policyCheck = spawnSync(
    process.execPath,
    ['--max-old-space-size=96', 'scripts/lab/archive-policy.mjs'],
    {
      env: {
        NODE_EXTRA_CA_CERTS: ca,
        URL_BASE: `https://localhost:${port}`,
        ARCHIVE_WRITER: token,
        ARCHIVE_POLICY: policy,
        ARCHIVE_READER: reader,
        LONG_ID: backup.id,
        SHORT_ID: short.id,
        SystemRoot: process.env.SystemRoot,
      },
      encoding: 'utf8',
      timeout: 30000,
    }
  );
  assert.equal(policyCheck.status, 0, policyCheck.stderr);
  console.log('重启后仍拒绝提前删除和覆盖。模拟推进 3285 天后，仅短期归档允许到期删除');
  const target = await cluster('target', provider);
  docker([
    'exec',
    target.id,
    'createuser',
    '-U',
    'postgres',
    '--no-inherit',
    '--no-superuser',
    '--no-createdb',
    '--no-createrole',
    'accthub_runtime',
  ]);
  const restore = ['restore', backup.id];
  // 只改动本次实验服务临时文件中的一个字节，再次翻转即可还原。
  const flip = () =>
    docker([
      'exec',
      vault,
      'node',
      '--input-type=module',
      '-e',
      `import {readFileSync,writeFileSync} from 'node:fs';const path='/tmp/${backup.id}.pg.enc';const data=readFileSync(path);data[13]^=1;writeFileSync(path,data)`,
    ]);
  flip();
  cli(target.id, verify, /归档摘要不一致/);
  cli(target.id, restore, /归档认证失败/);
  assert.equal(
    docker([
      'exec',
      target.id,
      'psql',
      '-U',
      'postgres',
      '-Atc',
      "select count(*) from pg_tables where schemaname='public'",
    ]),
    '0'
  );
  flip();
  assert.ok(cli(target.id, verify).verified);
  assert.equal(cli(target.id, restore).restored, true);
  assert.match(target.migrate(), /新增 0 项/);
  assert.equal(target.check('verify'), before);
  cli(target.id, restore, /目标库非空/);
  console.log('损坏拒绝、空库恢复、两店业务对账、解密、原单重放与防覆盖通过，耗时毫秒', Date.now() - started);
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
