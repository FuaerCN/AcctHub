import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { deliver } from '../../packages/assets/files.ts';
import { configure } from '../../packages/assets/index.ts';
import { inspect } from '../../packages/finance/reconcile.ts';
import { issueSession, verify } from '../../packages/identity/index.ts';
import {
  createReceipt,
  linkedReceipts,
  linkReceipts,
  receiptActor,
} from '../../packages/identity/receipt.ts';
import { post } from '../../packages/ledger/index.ts';
import { addCards, reveal } from '../../packages/store/cards.ts';
import { reserveCart } from '../../packages/store/cart.ts';
import { cancelCheckout, openCheckout } from '../../packages/store/checkout.ts';
import { orderAnswers, setForm } from '../../packages/store/forms.ts';
import { buy, finish } from '../../packages/store/index.ts';
import { temporaryDatabase } from '../temporary-postgres.ts';
import { decodeFile } from './archive.mjs';

const root = await mkdtemp(join(tmpdir(), 'accthub-portable-test-'));
const key = join(root, 'transport');
const file = join(root, 'shop.bin');
const admin = 'shop@example.org';
const password = randomBytes(18).toString('hex');
const tenant = randomUUID(),
  buyer = randomUUID(),
  actor = { tenant, buyer },
  sku = randomUUID();
const code = randomBytes(16).toString('hex');
const ownerActor = { tenant, buyer: randomUUID(), role: 'admin' };
const answer = randomUUID();
const bytes = randomBytes(2048),
  digest = createHash('sha256').update(bytes).digest('hex');
const sourceKey = randomBytes(32).toString('hex');
const targetKey = randomBytes(32).toString('hex');
const passwordFile = join(root, 'password');
let claimed, license, ledger, sealed, guestId, guestLicense;
const guestToken = randomUUID(),
  guestEmail = 'client@example.org',
  guestRequest = randomUUID();
for (const name of Object.keys(process.env)) {
  if (/^(STORE_|DATABASE_URL|PORTABLE_|ASSET_FILES_DIR)/i.test(name)) delete process.env[name];
}
async function cluster(stage, material, run) {
  const instance = await temporaryDatabase();
  const address = `postgres://postgres:${instance.password}@127.0.0.1:${instance.port}/postgres`;
  const client = postgres(address, { max: 1, onnotice: () => undefined });
  try {
    const files = join(root, stage);
    process.env.STORE_CARD_KEYS = JSON.stringify({ 1: material });
    process.env.ASSET_FILES_DIR = files;
    const env = {
      ...process.env,
      DATABASE_URL: address,
      PORTABLE_KEY_FILE: key,
      PORTABLE_ADMIN_EMAIL: admin,
      PORTABLE_PASSWORD_FILE: passwordFile,
    };
    execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], { env, stdio: 'inherit' });
    const runCli = (mode, path = file, id = tenant, overrides = {}) =>
      execFileSync(process.execPath, ['scripts/portable/main.mjs', mode, id, path], {
        env: { ...env, ...overrides },
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      });
    await run({ client, db: drizzle(client), files, runCli });
  } finally {
    await client.end();
    instance.close();
  }
}
try {
  await writeFile(key, randomBytes(32), { mode: 0o600 });
  await writeFile(passwordFile, password, { mode: 0o600 });
  await cluster('source', sourceKey, async ({ client, db, files, runCli }) => {
    const other = randomUUID();
    const adminId = ownerActor.buyer;
    await client`insert into tenants(tenant,slug) values(${tenant},'solo'),(${other},'other')`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values
      (${tenant},${adminId},${admin},'original','admin'), (${tenant},${buyer},'client@example.org','original','member'),
      (${other},${buyer},'foreign@example.org','original','member')`;
    const session = await issueSession(db, tenant, buyer);
    const channelSecret = randomUUID();
    await client`insert into integration_settings(tenant,buyer,kind,settings,key_version,sealed)
      values(${tenant},${adminId},'mail','{}',1,${channelSecret})`;
    const asset = randomUUID();
    await client`insert into offers(tenant,sku,title,kind,available,price,cost) values
      (${tenant},${sku},'卡密','card',2,500,100),(${tenant},${asset},'资源','license',2,100,0),
      (${other},${sku},'他店','license',12,50,0)`;
    await addCards(db, tenant, sku, [code, randomUUID()], { actor: adminId });
    await mkdir(join(files, tenant), { recursive: true });
    await writeFile(join(files, tenant, digest), bytes);
    await configure(
      db,
      { tenant, buyer: adminId, role: 'admin' },
      {
        sku: asset,
        revision: 0,
        days: 60,
        devices: 1,
        guide: '下载',
        filename: 'asset.bin',
        digest,
        downloads: 2,
        downloadDays: 30,
        updates: true,
      }
    );
    await post(db, tenant, 'initial', 'cash', `wallet:${buyer}`, 2000n);
    license = (await buy(db, actor, { sku: asset, requestId: randomUUID(), expectedCents: '100' })).id;
    await finish(db, actor, license, 'claimed');
    await deliver(db, actor, license, randomUUID(), digest);
    await createReceipt(db, tenant, { sku: asset, email: guestEmail, secret: guestToken });
    const receipt = await receiptActor(db, guestToken);
    guestId = receipt.buyer;
    const purchase = { sku: asset, requestId: guestRequest, expectedCents: '100' };
    await openCheckout(db, receipt, purchase);
    await post(db, tenant, 'guest-funds', 'cash', `wallet:${guestId}`, 100n);
    guestLicense = (await buy(db, receipt, purchase)).id;
    await finish(db, receipt, guestLicense, 'claimed');
    await deliver(db, receipt, guestLicense, randomUUID(), digest);
    const items = [101, 102].map((price) => ({
      sku: randomUUID(),
      instant: true,
      requestId: randomUUID(),
      expectedCents: String(price),
    }));
    for (const i of items)
      await client`insert into offers(tenant,sku,title,price,cost,available,instant) values(${tenant},${i.sku},'组合商品',${i.expectedCents},10,1,true)`;
    await reserveCart(db, actor, { items });
    await cancelCheckout(db, actor, items[1].requestId);
    await setForm(db, ownerActor, sku, {
      revision: 0,
      days: 3,
      fields: [{ label: '用途', kind: 'text', required: true, limit: 80, options: [] }],
    });
    claimed = (
      await buy(db, actor, {
        sku,
        requestId: randomUUID(),
        expectedCents: '500',
        form: { revision: 1, values: [answer] },
      })
    ).id;
    await client`update tenants set paused=true where tenant=${tenant}`;
    assert.throws(() => runCli('export'), /未结交易/);
    await finish(db, actor, claimed, 'claimed');
    // 另一个店铺只作为历史服务费的交易对手，其经营数据不得跟随本店迁出。
    const fee = randomUUID();
    await client`insert into branches(parent,agent,branch,administrator) values(${tenant},${buyer},${other},${buyer})`;
    await client`insert into shop_fees(id,tenant,agent,branch,sku,buyer,request_id,basis,cents,rule,state)
      values(${fee},${tenant},${buyer},${other},${sku},${buyer},${randomUUID()},100,1,'{}','held')`;
    await post(db, tenant, `fee_hold:${fee}`, `wallet:${buyer}`, `fee_pending:${buyer}`, 1n);
    assert.throws(() => runCli('export'), /未结交易/);
    await client`update shop_fees set state='earned' where id=${fee}`;
    await post(db, tenant, `fee_earned:${fee}`, `fee_pending:${buyer}`, 'fee_income', 1n);
    ledger = [...(await client`select * from ledger_entries where tenant=${tenant} order by event`)];
    sealed = (await client`select sealed from stock_cards where order_id=${claimed}`)[0].sealed;
    runCli('export');
    assert.throws(() => runCli('export'));
    const original = await readFile(file);
    assert.ok(
      !original.includes(code) && !original.includes('foreign@example.org') && !original.includes(bytes)
    );
    const plain = join(root, 'verified');
    const material = await readFile(key);
    try {
      await decodeFile(file, tenant, material, plain);
      const data = await readFile(plain);
      assert.ok(data.includes(bytes));
      for (const item of [
        other,
        'foreign@example.org',
        session,
        channelSecret,
        guestToken,
        sourceKey,
        code,
        answer,
        sealed,
      ]) {
        assert.ok(!data.includes(item), '归档包含未授权的数据');
      }
    } finally {
      material.fill(0);
      await rm(plain, { force: true });
    }
    original[original.length - 1] ^= 1;
    await writeFile(join(root, 'damaged'), original);
  });
  await cluster('target', targetKey, async ({ client, db, files, runCli }) => {
    assert.throws(() => runCli('import', join(root, 'damaged')));
    assert.throws(() => runCli('import', file, randomUUID()));
    assert.throws(
      () =>
        runCli('import', file, tenant, {
          ASSET_FILES_DIR: join(root, 'reuse'),
          STORE_CARD_KEYS: JSON.stringify({ 2: sourceKey }),
        }),
      /更换业务密钥/
    );
    assert.throws(
      () =>
        runCli('import', file, tenant, {
          ASSET_FILES_DIR: join(root, 'bad-owner'),
          PORTABLE_ADMIN_EMAIL: 'client@example.org',
        }),
      /有效管理员/
    );
    assert.equal((await client`select 1 from tenants`).length, 0);
    runCli('import');
    assert.throws(() => runCli('import'), /全新空库/);
    assert.deepEqual([...(await client`select tenant,paused from tenants`)], [{ tenant, paused: true }]);
    assert.equal(
      (
        await client`select 1 from sessions union all select 1 from integration_settings union all select 1 from branches`
      ).length,
      0
    );
    assert.equal(
      (
        await client`select cart_head from checkouts where cart_head is not null and state='cancelled' group by cart_head having count(*)=2`
      ).length,
      1
    );
    const [owner] = await client`select password_hash from accounts where role='admin'`;
    assert.ok(await verify(password, owner.password_hash));
    assert.equal(
      (await client`select 1 from accounts where tenant<>${tenant} or password_hash='original'`).length,
      0
    );
    assert.deepEqual([...(await client`select * from ledger_entries order by event`)], ledger);
    assert.equal((await inspect(db, tenant)).count, 0);
    assert.equal((await client`select available from offers where sku=${sku}`)[0].available, 1);
    assert.notEqual(
      (await client`select sealed from stock_cards where order_id=${claimed}`)[0].sealed,
      sealed
    );
    assert.equal(await reveal(db, tenant, buyer, claimed), code);
    assert.equal((await orderAnswers(db, ownerActor, claimed, true)).items[0].value, answer);
    assert.equal((await client`select 1 from portable_ledger where tenant=${tenant}`).length, 2);
    assert.deepEqual(await readFile(join(files, tenant, digest)), bytes);
    runCli('export', join(root, 'again.bin'));
    assert.deepEqual(Buffer.from((await deliver(db, actor, license, randomUUID(), digest)).bytes), bytes);
    await assert.rejects(deliver(db, actor, license, randomUUID(), digest), /UNAVAILABLE/);
    // 迁出前的游客凭证废止。离线模拟目标站发出的邮件验证码，验证后只恢复原订单的剩余下载额度。
    assert.equal(await receiptActor(db, guestToken), undefined);
    const member = { tenant, buyer, email: guestEmail, slug: 'solo', role: 'member' };
    assert.equal(await receiptActor(db, guestId, member), undefined);
    const mailCode = randomBytes(12).toString('hex');
    await client`insert into guest_links(tenant,member,email,digest) values(${tenant},${buyer},${guestEmail},${createHash('sha256').update(mailCode).digest('hex')})`;
    assert.equal(await linkReceipts(db, member, 'zh-CN', randomUUID()), false);
    assert.equal(await linkReceipts(db, member, 'zh-CN', mailCode), true);
    assert.equal(await linkReceipts(db, member, 'zh-CN', mailCode), false);
    assert.equal((await linkedReceipts(db, member))[0].requestId, guestRequest);
    const recovered = await receiptActor(db, guestId, member);
    assert.equal(recovered.buyer, guestId);
    assert.deepEqual(
      Buffer.from((await deliver(db, recovered, guestLicense, randomUUID(), digest)).bytes),
      bytes
    );
    await assert.rejects(deliver(db, recovered, guestLicense, randomUUID(), digest), /UNAVAILABLE/);
    await post(db, tenant, 'fresh', 'cash', `wallet:${buyer}`, 1n);
    assert.equal((await inspect(db, tenant)).count, 0);
  });
  console.log('两套独立 PostgreSQL 单店迁移、凭证重封、文件权益、空库限制和隔离核对通过');
} finally {
  await rm(root, { recursive: true, force: true });
}
