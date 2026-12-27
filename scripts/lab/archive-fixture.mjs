import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { sql as query } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { deliver } from '../../packages/assets/files.ts';
import { inspect } from '../../packages/finance/reconcile.ts';
import { reverse } from '../../packages/finance/reversals.ts';
import { balance, post } from '../../packages/ledger/index.ts';
import { addCards, reveal } from '../../packages/store/cards.ts';
import { buy, Conflict, finish } from '../../packages/store/index.ts';
import { rotate, verifyKeyRing } from '../../packages/store/keyring.ts';
import { sample } from './archive-data.mjs';
import { publisherForLab } from './publish.mjs';

const mode = process.argv[2];
assert.ok(mode === 'seed' || mode === 'verify');
const before = mode === 'seed';
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, before ? 'source' : 'target');
assert.equal(url.username, 'accthub_runtime');
assert.equal(url.pathname, '/postgres');
assert.equal(url.search, '');
assert.equal(process.env.ASSET_FILES_DIR, '/objects');
const sql = postgres(url.href, { connection: { 'accthub.tenant': 'system' }, max: 2 }),
  db = drizzle(sql);

async function seed(tenant, slug) {
  const buyer = randomUUID(),
    admin = randomUUID(),
    sku = randomUUID();
  const actor = { tenant, buyer };
  await sql`insert into tenants(tenant,slug) values(${tenant},${slug})`;
  await sql`insert into accounts(tenant,buyer,email,password_hash,role) values
    (${tenant},${buyer},'member@example.test','-','member'),
    (${tenant},${admin},'admin@example.test','-','admin')`;
  await sql`insert into offers(tenant,sku,title,price,cost,available,kind) values(${tenant},${sku},'恢复演练',900,400,4,'card')`;
  await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 4000n);
  await post(db, tenant, 'opening', 'inventory', 'equity', 1600n);
  assert.ok(
    await addCards(
      db,
      tenant,
      sku,
      Array.from({ length: 4 }, () => randomUUID())
    )
  );
  const result = await rotate(db, tenant, admin, 1, 2);
  assert.equal(result.remaining, '0');
  for (const revision of [1, 2, 3]) {
    const { digest } = sample(slug, Math.min(revision, 2));
    await sql`insert into asset_rules(tenant,sku,revision,actor,days,devices,guide,filename,digest,downloads,download_days,updates)
      values(${tenant},${sku},${revision},${admin},0,0,'','演练.bin',${digest},1,0,false)`;
    const order = await buy(db, actor, { requestId: randomUUID(), expectedCents: '900', sku });
    await finish(db, actor, order.id, 'claimed');
    if (revision === 2) await deliver(db, actor, order.id, randomUUID(), digest);
    if (revision === 3) assert.ok(await reverse(db, { tenant, buyer: admin }, order.id, '演练冲正'));
  }
  const refund = await buy(db, actor, { requestId: randomUUID(), expectedCents: '900', sku });
  await finish(db, actor, refund.id, 'refunded');
}

async function probe(actor, slug, orders) {
  const old = sample(slug, 1);
  const current = sample(slug, 2);
  const [historical, exhausted, revoked, refunded] = orders;
  const rollback = new Error('回滚下载抽查');
  const blocked = (e) => e instanceof Conflict && e.message === 'UNAVAILABLE';
  await assert.rejects(
    db.transaction(async (tx) => {
      for (const order of [exhausted, revoked, refunded]) {
        await assert.rejects(deliver(tx, actor, order.id, randomUUID(), current.digest), blocked);
      }
      const requestId = randomUUID();
      for (let i = 0; i < 2; i++) {
        const result = await deliver(tx, actor, historical.id, requestId, old.digest);
        assert.deepEqual(Buffer.from(result.bytes), old.bytes);
      }
      const counts = await tx.execute(query`SELECT request_id,revision FROM asset_downloads
      WHERE tenant=${actor.tenant} AND order_id=${historical.id}`);
      assert.equal(counts.length, 1);
      assert.equal(counts[0].request_id, requestId);
      assert.equal(counts[0].revision, 1);
      await assert.rejects(deliver(tx, actor, historical.id, randomUUID(), old.digest), blocked);
      throw rollback;
    }),
    (error) => error === rollback
  );
}

try {
  const { sync, files } = publisherForLab();
  Object.assign(process.env, files);
  // 新站的空密钥目录必须拒绝低于归档记录的托管快照。
  await sync('initial', before);
  await sync('stage');
  for (const [n, tenant] of JSON.parse(process.env.ARCHIVE_TENANTS).entries()) {
    const slug = `archive-${n}`;
    if (before) await seed(tenant, slug);
    await verifyKeyRing(db);
    assert.equal(
      (await sql`select count(*)::int n from stock_cards where tenant=${tenant} and key_version=2`)[0].n,
      4
    );
    const orders = await sql`select p.id,p.buyer,p.sku,p.request_id,p.asset_revision,r.digest,
      case when x.order_id is null then p.state else 'revoked' end as state
      from purchases p join asset_rules r on r.tenant=p.tenant and r.sku=p.sku and r.revision=p.asset_revision
      left join order_reversals x on x.tenant=p.tenant and x.order_id=p.id
      where p.tenant=${tenant} order by p.asset_revision,(p.state='refunded')`;
    assert.deepEqual(
      orders.map((o) => [o.asset_revision, o.state]),
      [
        [1, 'claimed'],
        [2, 'claimed'],
        [3, 'revoked'],
        [3, 'refunded'],
      ]
    );
    for (const order of orders)
      assert.equal(order.digest, sample(slug, Math.min(order.asset_revision, 2)).digest);
    const actor = { tenant, buyer: orders[0].buyer };
    const usage = () =>
      sql`select order_id,request_id,revision,started_at from asset_downloads where tenant=${tenant} order by order_id`;
    const downloads = await usage();
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].order_id, orders[1].id);
    assert.equal(downloads[0].revision, 2);
    if (!before) {
      await probe(actor, slug, orders);
      assert.deepEqual([...(await usage())], [...downloads]);
    }
    const content = [];
    for (const order of orders) {
      const replay = await buy(db, actor, {
        requestId: order.request_id,
        sku: order.sku,
        expectedCents: '900',
      });
      assert.equal(replay.id, order.id);
      assert.equal(replay.state, order.state);
      const value = await reveal(db, tenant, actor.buyer, order.id);
      if (order.state === 'claimed') assert.ok(value);
      else assert.equal(value, null);
      content.push(value);
    }
    assert.equal(await balance(db, tenant, `wallet:${actor.buyer}`), 2200n);
    assert.equal(await balance(db, tenant, 'sales'), 1800n);
    assert.equal(await balance(db, tenant, 'inventory'), -400n);
    const [{ available }] =
      await sql`select available from offers where tenant=${tenant} and sku=${orders[0].sku}`;
    assert.equal(available, 1);
    const checks = await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' });
    assert.equal(checks.count, 0);
    const entries =
      await sql`select event,debit,credit,cents,posted_at from ledger_entries where tenant=${tenant} order by event`;
    const digest = createHash('sha256')
      .update(JSON.stringify({ orders, entries, content, downloads }))
      .digest('hex');
    console.log(slug, entries.length, digest);
  }
  const [{ unsafe }] =
    await sql`select has_table_privilege(current_user,'ledger_balances','UPDATE') or has_column_privilege(current_user,'ledger_entries','posted_at','INSERT') as unsafe`;
  assert.equal(unsafe, false);
} finally {
  await sql.end();
}
