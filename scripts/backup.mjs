import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  mkdtempSync,
  openAsBlob,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { confirmInventory, pack, unpack } from './archive-assets.mjs';

const env = process.env;
function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}
function readSecret(name) {
  const file = env[`${name}_FILE`],
    text = env[name];
  requireValue(Boolean(file) !== Boolean(text), `请为 ${name} 只配置一种来源`);
  return file ? readFileSync(file, 'utf8').trim() : text;
}

// PG 工具只接收本次指定的数据库名，不能由归档内容指定连接参数。
function command(program, args) {
  const db = env.PGDATABASE,
    user = env.PGUSER,
    container = env.BACKUP_PG_CONTAINER;
  requireValue(
    [db, user].every((v) => v && /^[A-Za-z0-9_-]+$/.test(v)),
    '请指定 PGDATABASE 和 PGUSER'
  );
  const flags = ['--no-password', '--username', user, '--dbname', db, ...args];
  if (!container) return [program, flags];
  requireValue(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(container), '数据库容器名称无效');
  return ['docker', ['exec', '-i', container, program, ...flags]];
}
const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('BACKUP_')));
async function pg(program, args, target) {
  const [file, flags] = command(program, args);
  const dump = program === 'pg_dump';
  const proc = spawn(file, flags, {
    env: childEnv,
    stdio: [dump ? 'ignore' : 'pipe', dump ? 'pipe' : 'ignore', 'inherit'],
    timeout: 3600000,
  });
  const exited = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`${program} 失败`))));
  });
  try {
    await Promise.all([exited, dump ? pipeline(proc.stdout, ...target) : pipeline(...target, proc.stdin)]);
  } catch (error) {
    proc.kill();
    await exited.catch(() => undefined);
    throw error;
  }
}

// 转储与引用查询共用一个只读快照。受行级策略过滤时必须报错，不能静默漏掉其他分店。
async function withInventory(run) {
  const [file, flags] = command('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'FETCH_COUNT=256']);
  const proc = spawn(file, flags, {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 3600000,
  });
  const exited = new Promise((resolve) => {
    proc.once('error', () => resolve(false));
    proc.once('close', (code) => resolve(code === 0));
  });
  proc.stdin.on('error', () => proc.kill());
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const rows = lines[Symbol.asyncIterator]();
  try {
    proc.stdin.write(
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL row_security=off; SELECT pg_export_snapshot();\n'
    );
    const { value: snapshot } = await rows.next();
    requireValue(/^[A-Fa-f0-9]+-[A-Fa-f0-9]+-\d+$/.test(snapshot), '导出数据库快照失败');
    async function* references() {
      proc.stdin.end(`SELECT DISTINCT (tenant::text || digest) COLLATE "C" AS key
        FROM public.asset_rules WHERE digest IS NOT NULL ORDER BY 1;
        COMMIT;\n`);
      for await (const key of rows) yield key;
      requireValue(await exited, '读取数据库文件引用失败');
    }
    return await run(snapshot, references);
  } finally {
    lines.close();
    if (!proc.stdin.writableEnded) proc.stdin.end();
    if (proc.exitCode === null) proc.kill();
    await exited;
  }
}
function checkFresh() {
  const [file, flags] = command('psql', [
    '-XAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    `select
 not exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname !~ '^pg_' and n.nspname<>'information_schema')
 and not exists(select from pg_namespace where nspname !~ '^pg_' and nspname not in ('information_schema','public'))
 and exists(select from pg_roles where rolname='accthub_runtime' and not rolsuper and not rolcreatedb and not rolcreaterole and not rolinherit and not rolbypassrls and not rolreplication)`,
  ]);
  const result = execFileSync(file, flags, {
    env: childEnv,
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  requireValue(result.trim() === 't', '目标库非空或缺少受限运行角色');
}
const maxBytes = 16 * 1024 ** 3;
async function sha(stream, limit = maxBytes) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    requireValue(size <= limit, '归档超过大小上限');
    hash.update(chunk);
  }
  return hash.digest('hex');
}
async function run() {
  const [mode, requested, ...extra] = process.argv.slice(2);
  const pushing = mode === 'push',
    verifying = mode === 'verify',
    id = pushing ? randomUUID() : requested;
  requireValue(
    extra.length === (verifying ? 2 : 0) &&
      (pushing
        ? !requested
        : (mode === 'restore' || verifying) &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)),
    '用法：node scripts/backup.mjs push、restore <归档UUID> 或 verify <归档UUID> <SHA256> <保留截止UTC>'
  );
  const endpoint = new URL(env.BACKUP_ENDPOINT);
  requireValue(
    env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
      endpoint.protocol === 'https:' &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash,
    '存储必须为独立 HTTPS 地址'
  );
  const token = readSecret('BACKUP_TOKEN'),
    key = verifying ? null : readSecret('BACKUP_KEY');
  requireValue(
    /^[!-~]{16,2048}$/.test(token) && (verifying || (/^[0-9a-f]{64}$/i.test(key) && token !== key)),
    '令牌或归档密钥无效'
  );
  const uri = `${endpoint.href.replace(/\/$/, '')}/${id}.pg.enc`;
  const aad = Buffer.from(`accthub:archive:v2:${id}`);
  const headers = { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' };
  const validDate = (value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  function confirm(headers, until) {
    const deadline = headers.get('X-Archive-Retain-Until');
    requireValue(
      headers.get('X-Archive-Lock') === 'immutable' &&
        validDate(deadline) &&
        Date.parse(deadline) >= Date.parse(until) &&
        Date.parse(deadline) > Date.now(),
      '归档锁缺失、已过期或保留期不足'
    );
    return deadline;
  }
  const get = async (until) => {
    const response = await fetch(uri, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(3600000),
      cache: 'no-store',
    });
    try {
      requireValue(response.status === 200 && response.body, '归档读取失败');
      const retainUntil = until ? confirm(response.headers, until) : null;
      return { body: response.body, retainUntil };
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
  };
  if (verifying) {
    const [digest, until] = extra;
    requireValue(/^[0-9a-f]{64}$/.test(digest) && validDate(until), '外部登记摘要或截止时间无效');
    const { body, retainUntil } = await get(until);
    requireValue((await sha(body)) === digest, '归档摘要不一致');
    console.log(JSON.stringify({ id, verified: true, retainUntil }));
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'acct-backup-'));
  try {
    const encrypted = join(dir, 'archive'),
      plain = join(dir, 'restore');
    if (pushing) {
      const days = env.BACKUP_RETENTION_DAYS;
      requireValue(
        /^[1-9]\d{0,4}$/.test(days) && Number(days) <= 36500,
        '请明确指定 1 至 36500 天的归档保留期'
      );
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
      cipher.setAAD(aad);
      writeFileSync(encrypted, iv, { mode: 0o600, flag: 'wx' });
      const stats = { assets: 0 };
      await withInventory((snapshot, references) =>
        pg(
          'pg_dump',
          ['--format=custom', `--snapshot=${snapshot}`],
          [
            (stream) => pack(stream, references, env.ASSET_FILES_DIR, maxBytes - 28, stats),
            cipher,
            createWriteStream(encrypted, { flags: 'a' }),
          ]
        )
      );
      appendFileSync(encrypted, cipher.getAuthTag());
      const blob = await openAsBlob(encrypted);
      requireValue(blob.size > 28 && blob.size <= maxBytes, '归档大小超出范围');
      const digest = await sha(createReadStream(encrypted));
      const until = new Date(Date.now() + Number(days) * 86400000).toISOString();
      const upload = await fetch(uri, {
        method: 'PUT',
        headers: {
          ...headers,
          'X-Archive-Lock': 'immutable',
          'X-Archive-Retain-Until': until,
          'If-None-Match': '*',
          'Content-Type': 'application/octet-stream',
        },
        body: blob,
        redirect: 'error',
        signal: AbortSignal.timeout(3600000),
      });
      await upload.body?.cancel();
      requireValue([200, 201, 204].includes(upload.status), '归档写入失败');
      const confirmed = confirm(upload.headers, until);
      const { body, retainUntil } = await get(confirmed);
      requireValue((await sha(body, blob.size)) === digest, '远端回读不一致');
      console.log(JSON.stringify({ id, bytes: blob.size, ...stats, sha256: digest, retainUntil }));
      return;
    }
    let size = 0;
    await pipeline(
      (await get()).body,
      async function* bounded(stream) {
        for await (const chunk of stream) {
          size += chunk.length;
          requireValue(size <= maxBytes, '归档超过大小上限');
          yield chunk;
        }
      },
      createWriteStream(encrypted, { flags: 'wx', mode: 0o600 })
    );
    requireValue(size > 28, '归档认证失败');
    const blob = await openAsBlob(encrypted);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'hex'),
      Buffer.from(await blob.slice(0, 12).arrayBuffer()),
      { authTagLength: 16 }
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(await blob.slice(-16).arrayBuffer()));
    // 完整验证认证标签后才允许启动还原程序。临时文件仅当前用户可读。
    try {
      await pipeline(
        createReadStream(encrypted, { start: 12, end: size - 17 }),
        decipher,
        createWriteStream(plain, { flags: 'wx', mode: 0o600 })
      );
    } catch {
      throw new Error('归档认证失败或临时空间不足');
    }
    checkFresh();
    const { pgBytes, assets, inventory } = await unpack(plain, env.ASSET_FILES_DIR);
    await pg(
      'pg_restore',
      ['--exit-on-error', '--single-transaction'],
      [createReadStream(plain, { end: pgBytes - 1 })]
    );
    await withInventory((_snapshot, references) =>
      confirmInventory(references, inventory, env.ASSET_FILES_DIR)
    );
    console.log(JSON.stringify({ id, restored: true, assets }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await run();
} catch (error) {
  const reason =
    error instanceof Error && /^[\u4e00-\u9fff]|^pg_(dump|restore) 失败/.test(error.message)
      ? error.message
      : '请核查连接、凭据和临时存储';
  console.error('备份操作未完成', reason);
  process.exitCode = 1;
}
