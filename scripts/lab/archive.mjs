import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { sample } from './archive-data.mjs';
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
  const check = (mode, files) =>
    start(
      `check-${name}`,
      net,
      image,
      ['node', 'scripts/lab/archive-fixture.mjs', mode],
      {
        DATABASE_URL: `postgres://accthub_runtime:${runtime}@${name}/postgres`,
        ...provider.env,
        ...(files ? { ASSET_FILES_DIR: '/restored' } : {}),
      },
      [
        ...provider.flags,
        // Linux 挂载保留宿主机的 0700 和 0600 权限，按实际恢复用户回读。
        ...(files && process.platform === 'linux' ? ['--user', String(process.getuid())] : []),
        ...(files ? ['-v', `${files}:/restored:ro`] : []),
      ],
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
  const assets = join(dir, 'source-files');
  const restored = join(dir, 'target-files');
  const tenants = docker([
    'exec',
    source.id,
    'psql',
    '-U',
    'postgres',
    '-XAtc',
    "select tenant,slug from tenants where slug like 'archive-%' order by slug",
  ])
    .split(/\r?\n/)
    .map((line) => line.split('|'));
  assert.equal(tenants.length, 2);
  const objects = tenants.flatMap(([tenant, slug]) => {
    assert.match(tenant, /^[a-f0-9-]{36}$/);
    mkdirSync(join(assets, tenant), { recursive: true });
    writeFileSync(join(assets, tenant, '0'.repeat(64)), '未发布内容');
    return [1, 2].map((version) => ({ tenant, ...sample(slug, version) }));
  });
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
      ...(args[0] === 'verify' ? {} : { ASSET_FILES_DIR: args[0] === 'push' ? assets : restored }),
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
  cli(source.id, ['push'], /私有文件缺失/);
  for (const { tenant, digest, bytes } of objects) writeFileSync(join(assets, tenant, digest), bytes);
  const old = objects[0];
  const path = join(assets, old.tenant, old.digest);
  writeFileSync(path, '损坏');
  cli(source.id, ['push'], /私有文件摘要不一致/);
  writeFileSync(path, old.bytes);
  const short = cli(source.id, ['push'], undefined, 30);
  const backup = cli(source.id, ['push']);
  assert.equal(backup.assets, objects.length);
  assert.ok(Date.parse(backup.retainUntil) >= started + 3650 * 86400000);
  const verify = ['verify', backup.id, backup.sha256, backup.retainUntil];
  assert.ok(cli(source.id, verify).verified);
  cli(source.id, ['verify', short.id, short.sha256, backup.retainUntil], /保留期不足/);
  assert.match(backup.sha256, /^[a-f0-9]{64}$/);
  console.log('异地归档写入并回读校验通过，字节数', backup.bytes);
  docker(['stop', '-t', '5', source.id]);
  assert.equal(docker(['inspect', '--format', '{{.State.Running}}', source.id]), 'false');
  rmSync(assets, { recursive: true });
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
      `import {openSync,closeSync,readSync,writeSync} from 'node:fs';const fd=openSync('/tmp/${backup.id}.pg.enc','r+');const b=Buffer.alloc(1);readSync(fd,b,0,1,13);b[0]^=1;writeSync(fd,b,0,1,13);closeSync(fd)`,
    ]);
  flip();
  cli(target.id, verify, /归档摘要不一致/);
  cli(target.id, restore, /归档认证失败/);
  assert.equal(existsSync(restored), false);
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
  mkdirSync(restored);
  writeFileSync(join(restored, 'sentinel'), '原始内容');
  cli(target.id, restore, /文件恢复目标已存在/);
  assert.equal(readFileSync(join(restored, 'sentinel'), 'utf8'), '原始内容');
  rmSync(restored, { recursive: true });
  const result = cli(target.id, restore);
  assert.equal(result.restored, true);
  assert.equal(result.assets, objects.length);
  for (const [tenant] of tenants) assert.equal(readdirSync(join(restored, tenant)).length, 2);
  for (const { tenant, digest, bytes } of objects)
    assert.deepEqual(readFileSync(join(restored, tenant, digest)), bytes);
  console.log('两店私有文件、历史版本、引用去重、缺失损坏拒绝与目录防覆盖通过');
  assert.match(target.migrate(), /新增 0 项/);
  assert.equal(target.check('verify', restored), before);
  cli(target.id, restore, /目标库非空/);
  console.log(
    '损坏拒绝、空库恢复、两店业务对账、解密、历史订单下载、原单重放与防覆盖通过，耗时毫秒',
    Date.now() - started
  );
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
