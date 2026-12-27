import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { verifyDataKeys } from '../packages/keys/index.ts';
import { verifyKeyRing } from '../packages/store/keyring.ts';

const scopes = ['card', 'mfa', 'mail'];
const segment = z.string().regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/);
const ring = z
  .record(
    z.string().regex(/^[1-9]\d{0,8}$/),
    z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .toLowerCase()
  )
  .refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= 256);
const release = z.object({
  data: z.strictObject({ card: ring, mfa: ring, mail: ring }),
  metadata: z.object({
    version: z.int().positive(),
    destroyed: z.literal(false),
    deletion_time: z.literal(''),
  }),
});
const env = process.env;
const root = env.CUSTODY_DIR;
const file = (scope) => `${scope}.json`;
const validated = (condition) => {
  if (!condition) throw new Error();
};

function source() {
  const addr = new URL(env.VAULT_ADDR);
  validated(addr.protocol === 'https:' && addr.origin === env.VAULT_ADDR);
  const mount = segment.parse(env.VAULT_KV_MOUNT ?? 'secret'),
    path = segment.parse(env.VAULT_KV_PATH);
  const namespace = env.VAULT_NAMESPACE ? segment.parse(env.VAULT_NAMESPACE) : '';
  const url = `${addr.origin}/v1/${mount}/data/${path}`;
  return { url, namespace };
}
const protectedMode = Object.keys(env).some((name) => name.startsWith('CUSTODY_PKCS11_'));
function protect(action, manifest, input) {
  validated(protectedMode && env.CUSTODY_PKCS11_KEY);
  const aad = JSON.stringify([
    'accthub:kv2:v1',
    manifest.url,
    manifest.namespace,
    manifest.version,
    env.CUSTODY_PKCS11_KEY,
  ]);
  const result = spawnSync(
    '/usr/bin/python3',
    ['-I', fileURLToPath(new URL('./key-custody-p11.py', import.meta.url)), action, aad],
    { input, encoding: 'utf8', timeout: 15000, maxBuffer: 262144 }
  );
  validated(result.status === 0 && result.stdout.length);
  return result.stdout;
}
function validate(data, metadata) {
  const result = release.parse({ data, metadata });
  const materials = Object.values(result.data).flatMap((s) => Object.values(s));
  validated(new Set(materials).size === materials.length);
  return result.data;
}
async function wrap() {
  const version = z.coerce.number().int().positive().parse(process.argv[3]);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    validated(size <= 131072);
    chunks.push(chunk);
  }
  const data = validate(JSON.parse(Buffer.concat(chunks).toString('utf8')), {
    version,
    deletion_time: '',
    destroyed: false,
  });
  const sealed = protect('seal', { version, ...source() }, JSON.stringify(data));
  console.log(JSON.stringify({ sealed }));
}
async function load() {
  const { url, namespace } = source();
  validated(isAbsolute(env.VAULT_TOKEN_FILE) && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
  const token = readFileSync(env.VAULT_TOKEN_FILE, 'utf8').trim();
  validated(/^[!-~]{1,8192}$/.test(token));
  const response = await fetch(url, {
    headers: { 'X-Vault-Token': token, ...(namespace ? { 'X-Vault-Namespace': namespace } : {}) },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    validated(size <= 256 * 1024);
    chunks.push(chunk);
  }
  const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
  const metadata = release.shape.metadata.parse(raw.metadata);
  const manifest = { version: metadata.version, url, namespace };
  let data = raw.data;
  if (protectedMode) {
    phase = 'PKCS#11 解封';
    const { sealed } = z.strictObject({ sealed: z.base64().min(40) }).parse(data);
    data = JSON.parse(protect('open', manifest, sealed));
  }
  return { manifest, data: validate(data, metadata) };
}
function flush(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function remove(path) {
  try {
    unlinkSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
function clear(directory) {
  for (const key of [...scopes, 'manifest']) remove(join(directory, file(key)));
  rmdirSync(directory);
}
function previous(link) {
  let target;
  try {
    target = readlinkSync(link);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  validated(/^release-[a-f0-9-]{36}$/.test(target));
  const directory = join(root, target);
  validated(lstatSync(directory).isDirectory());
  const read = (key) => JSON.parse(readFileSync(join(directory, file(key)), 'utf8'));
  return {
    directory,
    manifest: read('manifest'),
    data: Object.fromEntries(scopes.map((k) => [k, ring.parse(read(k))])),
  };
}
function compare(old, next, retire) {
  const removed = {};
  if (!old) return removed;
  const { version, url, namespace } = old.manifest;
  validated(
    next.manifest.url === url && next.manifest.namespace === namespace && next.manifest.version >= version
  );
  for (const scope of scopes) {
    const prior = old.data[scope],
      fresh = next.data[scope];
    const min = Math.min(...Object.keys(fresh)),
      max = Math.max(...Object.keys(prior));
    for (const [v, k] of Object.entries(fresh)) validated(+v > max || prior[v] === k);
    for (const v of Object.keys(prior))
      if (!fresh[v]) {
        // 先发布，再轮换，最后只允许撤下连续的旧版本。
        validated(retire && +v < min && prior[min] === fresh[min]);
        removed[scope] = min;
      }
    if (next.manifest.version === version) validated(JSON.stringify(prior) === JSON.stringify(fresh));
  }
  return removed;
}
async function verify(tx, directory, removed) {
  for (const scope of scopes) {
    const key = `STORE_${scope.toUpperCase()}_KEYS`;
    validated(!env[key]);
    env[`${key}_FILE`] = join(directory, file(scope));
  }
  phase = '退役检查';
  if (Object.keys(removed).length) {
    // 退役时阻止并发新建尚未轮换的租户。没有历史密文的租户也要显式切换。
    await tx.execute(sql`LOCK TABLE tenants IN SHARE MODE`);
    for (const [scope, min] of Object.entries(removed)) {
      const missing =
        scope === 'card'
          ? await tx.execute(
              sql`SELECT 1 FROM tenants t WHERE NOT EXISTS(SELECT FROM card_rotations r WHERE r.tenant=t.tenant AND r.version>=${min}) LIMIT 1`
            )
          : await tx.execute(
              sql`SELECT 1 FROM tenants t WHERE NOT EXISTS(SELECT FROM data_rotations r WHERE r.tenant=t.tenant AND r.scope=${scope} AND r.version>=${min}) LIMIT 1`
            );
      validated(!missing.length);
    }
  }
  phase = '数据库校验';
  await verifyKeyRing(tx);
  for (const scope of ['mfa', 'mail']) await verifyDataKeys(tx, scope);
}
// 从共享历史校验新主机，不依赖站点磁盘仍保有上次的发布目录。
async function register(tx, candidate, retire) {
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  const { version, url, namespace } = candidate.manifest;
  const source = digest(JSON.stringify([url, namespace]));
  const tags = Object.fromEntries(
    scopes.map((scope) => [
      scope,
      Object.fromEntries(Object.entries(candidate.data[scope]).map(([v, key]) => [v, digest(key)])),
    ])
  );
  const [prior] = await tx.execute(
    sql`select revision,source,tags from custody_releases order by revision desc limit 1`
  );
  if (prior) {
    validated(prior.source === source);
    const previousVersion = Number(prior.revision);
    const removed = compare(
      { manifest: { url, namespace, version: previousVersion }, data: prior.tags },
      { manifest: candidate.manifest, data: tags },
      retire
    );
    if (previousVersion === version) return removed;
    await insert();
    return removed;
  }
  await insert();
  return {};
  async function insert() {
    const [card, mfa, mail] = scopes.map((k) => Math.min(...Object.keys(tags[k])));
    await tx.execute(sql`insert into custody_releases(revision,source,tags,card_floor,mfa_floor,mail_floor)
     values(${version},${source},${JSON.stringify(tags)}::jsonb,${card},${mfa},${mail})`);
  }
}
async function publish(client, candidate, retire) {
  const link = join(root, 'current');
  await drizzle(client).transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('accthub:key-custody',0))`);
    phase = '版本核对';
    const old = previous(link),
      removed = { ...compare(old, candidate, retire), ...(await register(tx, candidate, retire)) };
    if (old?.manifest.version === candidate.manifest.version) {
      await verify(tx, old.directory, removed);
      return;
    }
    const id = randomUUID(),
      target = `release-${id}`,
      directory = join(root, target),
      temp = join(root, `next-${id}`);
    mkdirSync(directory, { mode: 0o700 });
    let swapped = false;
    try {
      for (const [name, content] of Object.entries({ ...candidate.data, manifest: candidate.manifest })) {
        const path = join(directory, file(name));
        writeFileSync(path, JSON.stringify(content), { flag: 'wx', mode: 0o600, flush: true });
      }
      flush(directory);
      await verify(tx, directory, removed);
      phase = '文件切换';
      symlinkSync(target, temp);
      renameSync(temp, link);
      swapped = true;
      flush(root);
      if (old) clear(old.directory);
      flush(root);
    } finally {
      remove(temp);
      if (!swapped) clear(directory);
    }
  });
}
let client;
let phase = '配置';
try {
  const action = process.argv[2];
  if (action === 'wrap' && process.argv.length === 4) {
    phase = 'PKCS#11 封装';
    await wrap();
  } else {
    validated(
      process.platform === 'linux' &&
        process.argv.length === 3 &&
        ['sync', 'retire'].includes(action) &&
        env.DATABASE_URL &&
        isAbsolute(root)
    );
    const info = lstatSync(root);
    validated(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0);
    phase = 'HTTPS 读取';
    const candidate = await load();
    phase = '数据库连接';
    client = postgres(env.DATABASE_URL, {
      max: 1,
      connect_timeout: 5,
      connection: { 'accthub.tenant': 'system', statement_timeout: 30000, lock_timeout: 5000 },
    });
    await publish(client, candidate, action === 'retire');
    console.log(`Vault 密钥环校验完成，快照版本 ${candidate.manifest.version}`);
  }
} catch {
  console.error(`密钥发布未确认，请检查${phase}及当前快照`);
  process.exitCode = 1;
} finally {
  if (client) await client.end();
}
