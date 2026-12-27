import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { decrypt, keysFor, material } from '../../packages/keys/index.ts';
import { notify } from '../../packages/mail/index.ts';
import { open } from '../../packages/store/keyring.ts';

const addr = 'https://vault.lab.test';
const { DATABASE_URL, NODE_EXTRA_CA_CERTS } = process.env;
const scopes = ['card', 'mfa', 'mail'];
const root = '/tmp/keys';
const random = () => randomBytes(32).toString('hex');
const triple = () => Object.fromEntries(scopes.map((k) => [k, random()]));
const one = triple(),
  two = triple();
const pin = randomUUID(),
  so = randomUUID(),
  tokenLabel = 'custody-test';
const hsm = {
  SOFTHSM2_CONF: '/tmp/token.conf',
  CUSTODY_PKCS11_MODULE: '/usr/lib/softhsm/libsofthsm2.so',
  CUSTODY_PKCS11_TOKEN: tokenLabel,
  CUSTODY_PKCS11_KEY: 'snapshot-01',
  CUSTODY_PKCS11_PIN_FILE: '/tmp/pin',
};
const source = { VAULT_ADDR: addr, VAULT_KV_PATH: 'accthub/live' };
const tokenFile = '/tmp/reader';
const publisher = {
  ...hsm,
  ...source,
  VAULT_TOKEN_FILE: tokenFile,
  NODE_EXTRA_CA_CERTS,
  DATABASE_URL,
  CUSTODY_DIR: root,
};
for (const dir of [root, '/tmp/tokens']) mkdirSync(dir, { mode: 0o700 });
writeFileSync(hsm.SOFTHSM2_CONF, 'directories.tokendir = /tmp/tokens\nlog.level = ERROR\n');
writeFileSync(hsm.CUSTODY_PKCS11_PIN_FILE, pin, { mode: 0o600 });
function run(bin, args, env, input, ok = true) {
  const result = spawnSync(bin, args, { env, input, timeout: 25000, encoding: 'utf8' });
  assert.equal(result.status, ok ? 0 : 1, `${bin} ${args[0]} 运行结果异常`);
  return result.stdout;
}
realpathSync(hsm.CUSTODY_PKCS11_MODULE);
run(
  '/usr/bin/softhsm2-util',
  ['--init-token', '--free', '--label', tokenLabel, '--so-pin', so, '--pin', pin],
  { SOFTHSM2_CONF: hsm.SOFTHSM2_CONF }
);
run('/usr/bin/python3', ['-I', 'scripts/key-custody-p11.py', 'create'], hsm);
console.log('SoftHSM2 令牌创建、AES 密钥不可导出属性验证通过');
let admin;
async function vault(path, body, expected = 200, token = admin) {
  const response = await fetch(`${addr}/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-vault-token': token } : {}) },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(response.status, expected, path);
  return response.status === 204 ? null : response.json();
}
for (let i = 0; ; i++) {
  try {
    await vault('sys/init');
    break;
  } catch (error) {
    if (i > 15) throw error;
    await wait(500);
  }
}
const init = await vault('sys/init', { secret_shares: 1, secret_threshold: 1 });
assert.equal((await vault('sys/unseal', { key: init.keys[0] })).sealed, false);
admin = init.root_token;
const path = 'secret/data/accthub/live';
await vault('sys/mounts/secret', { type: 'kv', options: { version: '2' } }, 204);
await vault('sys/policies/acl/reader', { policy: `path "${path}" { capabilities = ["read"] }` }, 204);
const reader = (
  await vault('auth/token/create', { policies: ['reader'], ttl: '10m', no_default_policy: true })
).auth.client_token;
writeFileSync(tokenFile, reader, { mode: 0o600 });
await vault(path, { data: { invalid: true } }, 403, reader);
console.log('独立 Vault 初始化、解封及 KV v2 只读策略通过');
function wrap(version, data) {
  const text = run(
    process.execPath,
    ['scripts/key-custody.mjs', 'wrap', String(version)],
    { ...source, ...hsm },
    JSON.stringify(data)
  );
  assert(
    !Object.values(data)
      .flatMap((k) => Object.values(k))
      .some((k) => text.includes(k))
  );
  const result = JSON.parse(text);
  assert.deepEqual(Object.keys(result), ['sealed']);
  return result;
}
async function put(version, data) {
  const result = await vault(path, { options: { cas: version - 1 }, data });
  assert.equal(result.data.version, version);
  assert.deepEqual((await vault(path, undefined, 200, reader)).data.data, data);
}
function sync(ok = true, action = 'sync', options = {}) {
  const old = ok ? null : readlinkSync(`${root}/current`);
  const output = run(
    process.execPath,
    ['scripts/key-custody.mjs', action],
    { ...publisher, ...options },
    undefined,
    ok
  );
  if (!ok) assert.equal(readlinkSync(`${root}/current`), old);
  assert(![admin, reader, pin, ...Object.values(one), ...Object.values(two)].some((k) => output.includes(k)));
}
const data = (version) =>
  Object.fromEntries(
    scopes.map((k) => [
      k,
      version === 1 ? { 1: one[k] } : version === 2 ? { 1: one[k], 2: two[k] } : { 2: two[k] },
    ])
  );
const sql = postgres(DATABASE_URL);
const db = drizzle(sql);
try {
  const first = wrap(1, data(1));
  await put(1, first);
  sync();
  for (const scope of scopes)
    process.env[`STORE_${scope.toUpperCase()}_KEYS_FILE`] = `${root}/current/${scope}.json`;
  const password = randomUUID();
  const who = await createTenant(db, 'secured', 'vault@example.org', password);
  const token = await issueSession(db, who.tenant, who.buyer);
  const app = createApp(db);
  async function call(path, body) {
    const res = await app.request(`https://store.test/api/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, path);
    return res.json();
  }
  const code = randomUUID();
  await call('offers', { title: '测试商品', price: '1200', cost: '0', available: 1, codes: [code] });
  await call('auth/mfa/start', { password });
  Object.assign(process.env, { MAIL_FROM: 'offline@example.org', RESEND_API_KEY: 'offline' });
  assert(await notify(db, who, 'registered'));
  async function check(version) {
    const key = (k) => material(keysFor(k), version);
    const [card] = await sql`select sku,sealed,key_version from stock_cards`;
    const [factor] = await sql`select sealed,key_version from account_factors`;
    const [mail] = await sql`select sealed,id,key_version from mail_outbox`;
    assert([card, factor, mail].every((r) => r.key_version === version));
    assert(open(key('card'), who.tenant, card.sku, card.sealed) === code);
    return [
      decrypt(key('mfa'), `totp:${who.tenant}:${who.buyer}`, factor.sealed),
      decrypt(key('mail'), `${mail.id}:${who.tenant}:${who.buyer}`, mail.sealed),
    ];
  }
  const before = await check(1);
  await put(2, wrap(2, data(2)));
  sync(false, 'sync', { CUSTODY_PKCS11_KEY: 'absent' });
  sync();
  await put(3, wrap(3, data(3)));
  sync(false, 'retire');
  for (const scope of scopes) {
    const state = await call(`manage/${scope}-keys`, { version: 1, next: 2 });
    assert.equal(state.version, 2);
    assert.equal(state.remaining, '0');
  }
  sync(true, 'retire');
  for (const k of scopes) assert.deepEqual([...keysFor(k).keys()], [2]);
  const after = await check(2);
  assert(after.every((v, i) => v === before[i]));
  console.log('三环封装、发布、轮换、退役和原密文内容核验通过');
  await put(4, first);
  sync(false);
  await vault('sys/seal', {}, 204);
  sync(false);
  assert((await check(2)).every((v, i) => v === after[i]));
  console.log('错误令牌密钥、旧快照重放及 Vault 封存期间保留最后快照通过');
} finally {
  await sql.end();
}
