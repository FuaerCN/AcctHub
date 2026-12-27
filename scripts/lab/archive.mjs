import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import { acquire } from '../archive-lock.mjs';
import { sample } from './archive-data.mjs';
import { createVault } from './custody.mjs';
import { build, cleanup, docker, image, label, network, ready, secret, start } from './docker.mjs';

if (process.argv.length !== 2) throw new Error('隔离恢复演练不接收外部参数');
acquire('archive-drill', label);
const allowed =
  /^(PATH|SystemRoot|TEMP|TMP|TMPDIR|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|XDG_RUNTIME_DIR|DOCKER_CONFIG|DOCKER_CONTEXT|DOCKER_HOST)$/i;
for (const name of Object.keys(process.env)) if (!allowed.test(name)) delete process.env[name];
process.env.ACCT_LAB_SERIAL = '1';
const daemon = docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
for (const host of [daemon, process.env.DOCKER_HOST ?? daemon]) {
  if (!/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/.test(host)) throw new Error('隔离演练只允许本机 Docker');
}
const tenants = [randomUUID(), randomUUID()];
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
        ASSET_FILES_DIR: '/objects',
        ARCHIVE_TENANTS: JSON.stringify(tenants),
      },
      [
        ...provider.flags,
        // Linux 挂载保留宿主机的 0700 和 0600 权限，按实际恢复用户回读。
        ...(process.platform === 'linux' ? ['--user', String(process.getuid())] : []),
        '-v',
        `${files}:/objects:ro`,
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
  const assets = join(dir, 'source-files');
  const restored = join(dir, 'target-files');
  const objects = tenants.flatMap((tenant, n) => {
    const slug = `archive-${n}`;
    mkdirSync(join(assets, tenant), { recursive: true });
    writeFileSync(join(assets, tenant, '0'.repeat(64)), '未发布内容');
    return [1, 2].map((version) => ({ tenant, ...sample(slug, version) }));
  });
  for (const { tenant, digest, bytes } of objects) writeFileSync(join(assets, tenant, digest), bytes);
  const before = source.check('seed', assets);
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
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.test(k)));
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
  const old = objects[0];
  const path = join(assets, old.tenant, old.digest);
  rmSync(path);
  cli(source.id, ['push'], /私有文件缺失/);
  writeFileSync(path, '损坏');
  cli(source.id, ['push'], /私有文件摘要不一致/);
  writeFileSync(path, old.bytes);
  const short = cli(source.id, ['push'], undefined, 30);
  const backup = cli(source.id, ['push']);
  assert.equal(backup.assets, objects.length);
  assert.ok(Date.parse(backup.retainUntil) >= started + 3650 * 86400000);
  const register = join(dir, 'register.jsonl');
  const tokenFile = join(dir, 'reader');
  writeFileSync(register, [short, backup].map((entry) => JSON.stringify(entry)).join('\n'), { mode: 0o600 });
  writeFileSync(tokenFile, reader, { mode: 0o600 });
  function review(days, expected) {
    const run = spawnSync(process.execPath, ['--max-old-space-size=96', 'scripts/archive-review.mjs'], {
      env: {
        SystemRoot: process.env.SystemRoot,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        BACKUP_ENDPOINT: `https://localhost:${port}/objects`,
        NODE_EXTRA_CA_CERTS: ca,
        BACKUP_REVIEW_TOKEN_FILE: tokenFile,
        BACKUP_REVIEW_REGISTER: register,
        BACKUP_REVIEW_MIN_DAYS: String(days),
      },
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(run.status, expected.failed ? 1 : 0, run.stderr);
    const reports = run.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(reports.at(-1), expected);
    assert.equal(reports[0].id, backup.id);
    assert.equal(existsSync(join(dir, 'accthub-archive-review.lock')), false);
  }
  review(0, { eligible: 2, checked: 2, failed: 0 });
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
  review(365, { eligible: 1, checked: 1, failed: 1 });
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
  review(365, { eligible: 1, checked: 1, failed: 0 });
  assert.ok(cli(target.id, verify).verified);
  mkdirSync(restored);
  writeFileSync(join(restored, 'sentinel'), '原始内容');
  cli(target.id, restore, /文件恢复目标已存在/);
  assert.equal(readFileSync(join(restored, 'sentinel'), 'utf8'), '原始内容');
  rmSync(restored, { recursive: true });
  const result = cli(target.id, restore);
  assert.equal(result.restored, true);
  assert.equal(result.assets, objects.length);
  for (const tenant of tenants) assert.equal(readdirSync(join(restored, tenant)).length, 2);
  for (const { tenant, digest, bytes } of objects)
    assert.deepEqual(readFileSync(join(restored, tenant, digest)), bytes);
  console.log('两店私有文件、历史版本、引用去重、缺失损坏拒绝与目录防覆盖通过');
  assert.match(target.migrate(), /新增 0 项/);
  assert.equal(target.check('verify', restored), before);
  cli(target.id, restore, /目标库非空/);
  console.log(
    '保留期复核、损坏拒绝、空库恢复、两店账本、历史版本下载、撤销与额度拒绝、同号去重、试下载回滚通过，耗时毫秒',
    Date.now() - started
  );
} finally {
  try {
    cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
