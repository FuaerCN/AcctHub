import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { deliver } from '../../packages/assets/files.ts';
import { inspect } from '../../packages/finance/reconcile.ts';
import { balance, post } from '../../packages/ledger/index.ts';
import { addCards, reveal } from '../../packages/store/cards.ts';
import { buy, finish } from '../../packages/store/index.ts';
import { rotate, verifyKeyRing } from '../../packages/store/keyring.ts';
import { sample } from './archive-data.mjs';
import { publisherForLab } from './publish.mjs';

const sql = postgres(process.env.DATABASE_URL, { connection: { 'accthub.tenant': 'system' }, max: 3 }),
  db = drizzle(sql);
try {
  const before = process.argv[2] === 'seed';
  const { sync, files } = publisherForLab();
  Object.assign(process.env, files);
  // 新站的空密钥目录必须拒绝低于归档记录的托管快照。
  await sync('initial', before);
  await sync('stage');
  for (let n = 0; n < 2; n++) {
    const slug = `archive-${n}`;
    if (before) {
      const tenant = randomUUID(),
        buyer = randomUUID(),
        sku = randomUUID();
      await sql`insert into tenants(tenant,slug) values(${tenant},${slug})`;
      await sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},'member@example.test','-')`;
      await sql`insert into offers(tenant,sku,title,price,cost,available,kind) values(${tenant},${sku},'恢复演练',900,400,2,'card')`;
      for (const revision of [1, 2, 3]) {
        const { digest } = sample(slug, Math.min(revision, 2));
        await sql`insert into asset_rules(tenant,sku,revision,actor,days,devices,guide,filename,digest,downloads,download_days,updates)
          values(${tenant},${sku},${revision},${buyer},0,0,'','演练.bin',${digest},5,0,true)`;
      }
      await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 2000n);
      await post(db, tenant, 'opening', 'inventory', 'equity', 800n);
      assert.ok(await addCards(db, tenant, sku, [randomUUID(), randomUUID()]));
      const result = await rotate(db, tenant, buyer, 1, 2);
      assert.equal(result.remaining, '0');
      for (const state of ['claimed', 'refunded']) {
        const order = await buy(
          db,
          { tenant, buyer },
          { requestId: randomUUID(), expectedCents: '900', sku }
        );
        await finish(db, { tenant, buyer }, order.id, state);
      }
    }
    const [{ tenant }] = await sql`select tenant from tenants where slug=${slug}`;
    await verifyKeyRing(db);
    assert.equal(
      (await sql`select count(*)::int n from stock_cards where tenant=${tenant} and key_version=2`)[0].n,
      2
    );
    const orders =
      await sql`select id,buyer,sku,request_id,state from purchases where tenant=${tenant} order by id`;
    assert.equal(orders.length, 2);
    const links = await sql`SELECT r.digest FROM purchases p JOIN asset_rules r ON r.tenant=p.tenant
      AND r.sku=p.sku AND r.revision=p.asset_revision WHERE p.tenant=${tenant} AND p.state='claimed'`;
    assert.equal(links[0].digest, sample(slug, 2).digest);
    const paid = orders.find((r) => r.state === 'claimed');
    assert.ok(paid && orders.some((r) => r.state === 'refunded'));
    const actor = { tenant, buyer: paid.buyer };
    if (!before) {
      const file = sample(slug, 2),
        requestId = randomUUID();
      for (let i = 0; i < 2; i++) {
        const result = await deliver(db, actor, paid.id, requestId, file.digest);
        assert.deepEqual(Buffer.from(result.bytes), file.bytes);
      }
      const [count] =
        await sql`select count(*)::int as n from asset_downloads where tenant=${tenant} and order_id=${paid.id}`;
      assert.equal(count.n, 1);
    }
    const replay = await buy(db, actor, { requestId: paid.request_id, sku: paid.sku, expectedCents: '900' });
    assert.equal(replay.id, paid.id);
    const content = await reveal(db, tenant, paid.buyer, paid.id);
    assert.ok(content);
    assert.equal(await balance(db, tenant, `wallet:${paid.buyer}`), 1100n);
    assert.equal(await balance(db, tenant, 'sales'), 900n);
    assert.equal(await balance(db, tenant, 'inventory'), -400n);
    const [{ available }] =
      await sql`select available from offers where tenant=${tenant} and sku=${paid.sku}`;
    assert.equal(available, 1);
    const checks = await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' });
    assert.equal(checks.count, 0);
    const entries =
      await sql`select event,debit,credit,cents,posted_at from ledger_entries where tenant=${tenant} order by event`;
    const digest = createHash('sha256').update(JSON.stringify({ orders, entries, content })).digest('hex');
    console.log(slug, entries.length, digest);
  }
  const [{ unsafe }] =
    await sql`select has_table_privilege(current_user,'ledger_balances','UPDATE') or has_column_privilege(current_user,'ledger_entries','posted_at','INSERT') as unsafe`;
  assert.equal(unsafe, false);
} finally {
  await sql.end();
}
