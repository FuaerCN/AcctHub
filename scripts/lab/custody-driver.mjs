import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { decryptVersion, keyStatus, keyVersions } from '../../packages/keys/index.ts';
import { notify } from '../../packages/mail/index.ts';
import { status } from '../../packages/store/keyring.ts';
import { publisherForLab } from './publish.mjs';

const { LAB_TOKEN, DATABASE_URL } = process.env;
const { sync, files, token, scopes } = publisherForLab();
Object.assign(process.env, files, { MAIL_FROM: 'test@example.org', RESEND_API_KEY: 'offline' });
const sql = postgres(DATABASE_URL, { connection: { 'accthub.tenant': 'system' } }),
  db = drizzle(sql);
let app;
try {
  await sync('offline', false);
  writeFileSync(token, randomUUID());
  await sync('initial', false);
  writeFileSync(token, LAB_TOKEN);
  await sync('initial');
  const password = randomUUID();
  const actor = await createTenant(db, 'lab', 'admin@example.org', password);
  const session = await issueSession(db, actor.tenant, actor.buyer);
  app = fork('apps/api/main.ts', [], { env: { ...files, DATABASE_URL, PORT: '0' } });
  const [{ port }] = await Promise.race([
    once(app, 'message'),
    once(app, 'exit').then(() => {
      throw new Error('测试 API 启动异常');
    }),
  ]);
  async function call(path, body) {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
    });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const codes = Array.from({ length: 51 }, () => randomUUID());
  await call('offers', { title: '轮换授权', price: '100', cost: '0', available: codes.length, codes });
  await call('auth/mfa/start', { password });
  assert(await notify(db, actor, 'registered'));
  async function unpack(version) {
    const [factor] = await sql`SELECT sealed,key_version FROM account_factors WHERE tenant=${actor.tenant}`;
    const [mail] = await sql`SELECT sealed,id,key_version FROM mail_outbox WHERE tenant=${actor.tenant}`;
    const cards =
      await sql`SELECT sku,sealed,key_version FROM stock_cards WHERE tenant=${actor.tenant} ORDER BY id`;
    assert([factor, mail, ...cards].every((r) => r.key_version === version));
    assert(
      cards.every(
        (r, i) => decryptVersion('card', version, `${actor.tenant}:${r.sku}`, r.sealed) === codes[i]
      )
    );
    assert.equal(cards.length, codes.length);
    return [
      decryptVersion('mfa', version, `totp:${actor.tenant}:${actor.buyer}`, factor.sealed),
      decryptVersion('mail', version, `${mail.id}:${actor.tenant}:${actor.buyer}`, mail.sealed),
    ];
  }
  const before = await unpack(1);
  await sync('stage');
  await sync('stage');
  const delayed = '/tmp/delayed',
    fresh = '/tmp/fresh';
  for (const d of [delayed, fresh]) mkdirSync(d, { mode: 0o700 });
  await sync('initial', false, 'sync', delayed);
  await sync('stage', true, 'sync', delayed);
  for (const mode of ['initial', 'changed', 'duplicate', 'invalid', 'redirect', 'offline', 'retire'])
    await sync(mode, false);
  await sync('retire', false, 'retire');
  for (const scope of ['mail', 'mfa', 'card']) {
    const path = `manage/${scope}-keys`;
    assert.deepEqual((await call(path)).available, [2]);
    let result = await call(path, { version: 1, next: 2 });
    if (scope === 'card') {
      assert.equal(result.remaining, '1');
      await sync('retire', false, 'retire');
      result = await call(path, { version: 2, next: 2 });
    }
    assert.equal(result.version, 2);
    assert.equal(result.remaining, '0');
  }
  await sync('retire', true, 'retire');
  await sync('stage', false, 'sync', fresh);
  await sync('retire', true, 'sync', fresh);
  const history = await sql`select revision::int as v from custody_releases order by revision`;
  assert.deepEqual(
    history.map((r) => r.v),
    [1, 2, 3]
  );
  await sync('stage', false);
  await sync('offline', false);
  for (const scope of scopes) {
    assert.deepEqual([...keyVersions(scope)], [2]);
    assert.equal((await call(`manage/${scope}-keys`)).version, 2);
  }
  const after = await unpack(2);
  assert(after.every((value, i) => value === before[i]));
  const extra = randomUUID();
  await call('offers', { title: '离线写入', price: '10', cost: '0', available: 1, codes: [extra] });
  await call('auth/mfa/start', { password });
  assert(await notify(db, actor, 'changed'));
  const [{ cards, factors, messages }] = await sql`SELECT
 (SELECT count(*)::int FROM stock_cards WHERE key_version=2) AS cards,
 (SELECT count(*)::int FROM account_factors WHERE key_version=2) AS factors,
 (SELECT count(*)::int FROM mail_outbox WHERE key_version=2) AS messages`;
  assert.deepEqual([cards, factors, messages], [52, 1, 2]);
  // 模拟一个还没有撤下第一版文件的节点，新店也不得选回旧版。
  for (const k of scopes) process.env[`STORE_${k.toUpperCase()}_KEYS_FILE`] = `${delayed}/current/${k}.json`;
  const newcomer = await createTenant(db, 'later', 'new@example.org', randomUUID());
  assert.equal((await status(db, newcomer.tenant)).version, 2);
  for (const k of ['mfa', 'mail']) assert.equal((await keyStatus(db, k, newcomer.tenant)).version, 2);
  assert(await notify(db, newcomer, 'registered'));
  const [sent] = await sql`select key_version from mail_outbox where tenant=${newcomer.tenant}`;
  assert.equal(sent.key_version, 2);
  console.log('跨站点快照防回退、落后节点新租户密钥下限通过');
  console.log('三环 HTTPS 发布、热加载、轮换、退役和异常保留通过，51 条卡密、验证器和邮件解密一致');
} finally {
  if (app?.exitCode === null) {
    app.kill();
    await once(app, 'exit');
  }
  await sql.end();
}
