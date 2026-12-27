import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export const hosts = ['accthub.supply.invalid', 'json.supply.invalid', 'yunshutoken.com'];
const protocols = ['accthub', 'json', 'yunshu'];
const mapping = {
  paths: { products: '/goods', balance: '/funds', order: '/purchase', lookup: '/query' },
  request: { id: 'reference', sku: 'product', price: 'limit' },
  products: { rows: 'data.list', sku: 'product', title: 'name', price: 'amount', available: 'count' },
  balance: 'data.cash',
  receipt: {
    requestId: 'data.reference',
    sku: 'data.product',
    price: 'data.amount',
    id: 'data.id',
    state: 'data.status',
    paid: 'OK',
    delivery: 'data.content',
  },
};
export async function configure({ tenant, buyer, sql, db }) {
  const { addCards } = await import('../../packages/store/cards.ts');
  const { issueKey } = await import('../../packages/reseller/index.ts');
  const { post } = await import('../../packages/ledger/index.ts');
  const upstream = randomUUID(),
    agent = randomUUID(),
    remote = randomUUID(),
    sku = randomUUID();
  const codes = protocols.map(() => randomUUID());
  await sql`insert into tenants(tenant,slug) values(${upstream},${upstream})`;
  await sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${upstream},${agent},'supply@example.test','-','agent')`;
  await sql`insert into offers(tenant,sku,title,price,cost,available,kind) values
  (${upstream},${remote},'实验上游',150,100,1,'card'),(${tenant},${sku},'本店到货测试',300,150,0,'card')`;
  assert.ok(await addCards(db, upstream, remote, [codes[0]]));
  await post(db, upstream, 'initial-stock', 'inventory', 'equity', 100n);
  await post(db, upstream, 'initial-cash', 'cash', `wallet:${agent}`, 150n);
  await post(db, tenant, 'checkout-cash', 'cash', `wallet:${buyer}`, 900n);
  const { key } = await issueKey(db, { tenant: upstream, buyer: agent, role: 'agent' });
  const keys = [key, randomUUID(), `ysu_${randomUUID()}`];
  const sources = protocols.map((protocol, i) => ({
    tenant,
    id: protocol,
    protocol,
    key: keys[i],
    origin: `https://${hosts[i]}`,
    ...(i === 1 ? { mapping } : i === 2 ? { skus: ['Y-1'], ceilingCents: 150 } : {}),
  }));
  const choices = protocols.map((source, i) => ({ source, remoteSku: [remote, 'J-1', 'Y-1'][i] }));
  return {
    env: {
      UPSTREAM_SOURCES: JSON.stringify(sources),
      UPSTREAM_ROUTES: JSON.stringify([{ tenant, sku, choices }]),
    },
    config: { upstream, agent, sku, codes, keys, control: randomUUID() },
  };
}

// 本进程不持有应用数据库。每个来源只有一件库存，已扣款订单只能按原号取回。
const issued = [0, 0, 0],
  receipts = new Map();
let quotes = 0;
const lost = () => Response.json({ code: 'UNAVAILABLE' }, { status: 503 });
const absent = () => Response.json({ code: 'NOT_FOUND' }, { status: 404 });
export async function handle(request, config) {
  const { hostname, pathname } = new URL(request.url);
  const channel = hosts.indexOf(hostname);
  const auth = request.headers.get('authorization');
  if (channel === 0 && pathname === '/metrics' && auth === `Bearer ${config.control}`)
    return Response.json({ issued, quotes });
  if (channel < 0 || auth !== `Bearer ${config.keys[channel]}`) return Response.json({}, { status: 401 });
  const isPost = request.method === 'POST';
  const content = request.headers.get('content-type');
  if (channel === 0) {
    if (!/^\/api\/reseller\/v1\/(products|balance|orders(?:\/[0-9a-f-]{36})?)$/.test(pathname))
      return absent();
    const upstream = await fetch(`https://main.test${pathname}`, {
      method: request.method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: isPost ? await request.text() : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (isPost && upstream.ok) {
      issued[0]++;
      await upstream.arrayBuffer();
      return lost();
    }
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const available = issued[channel] ? 0 : 1;
  if (channel === 1) {
    if (!isPost && pathname === '/goods')
      return Response.json({
        data: { list: [{ product: 'J-1', name: '模板商品', amount: '150', count: available }] },
      });
    if (!isPost && pathname === '/funds') return Response.json({ data: { cash: available ? '150' : '0' } });
    if (!isPost && pathname.startsWith('/query/')) {
      const data = receipts.get(`json:${pathname.slice(7)}`);
      return data ? Response.json({ data }) : absent();
    }
    if (!isPost || pathname !== '/purchase' || content !== 'application/json') return absent();
    const { reference, product, limit } = await request.json();
    issued[1]++;
    if (!available || !reference || product !== 'J-1' || limit !== '150') return absent();
    const data = {
      reference,
      product,
      amount: limit,
      id: randomUUID(),
      status: 'OK',
      content: config.codes[1],
    };
    receipts.set(`json:${reference}`, data);
    // 付款成功但首包金额不符，任何交付必须等原号核查。
    return Response.json({ data: { ...data, amount: '151' } });
  }
  if (!isPost || content !== 'application/x-www-form-urlencoded') return absent();
  const form = new URLSearchParams(await request.text());
  const ok = (data) => Response.json({ code: 200, data });
  const requestId = form.get('request_no');
  switch (pathname) {
    case '/partner/v1/items':
      return ok([
        {
          children: [
            { code: 'Y-1', name: '云枢商品', user_price: '1.50', stock: available, status: 1, minimum: 1 },
          ],
        },
      ]);
    case '/partner/v1/connect':
      return ok({ balance: available ? '1.50' : '0.00' });
    case '/partner/v1/stock':
      return form.get('code') === 'Y-1' ? ok({ stock: available }) : absent();
    case '/partner/v1/quote':
      if (form.get('code') !== 'Y-1' || form.get('num') !== '1') return absent();
      return ok({ price: ++quotes === 1 ? '1.51' : '1.50', currency_code: 'CNY' });
    case '/partner/v1/order':
      issued[2]++;
      if (
        !requestId ||
        !available ||
        form.get('shared_code') !== 'Y-1' ||
        form.get('num') !== '1' ||
        form.get('contact') !== requestId.replaceAll('-', '')
      )
        return absent();
      receipts.set(`yunshu:${requestId}`, {
        tradeNo: randomUUID(),
        status: 1,
        amount: '1.50',
        secret: config.codes[2],
      });
      return lost();
    case '/partner/v1/orderStatus': {
      const data = receipts.get(`yunshu:${requestId}`);
      return data ? ok(data) : absent();
    }
    default:
      return absent();
  }
}
export async function exercise({ tenant, sql, db, config, call }) {
  const { inspect } = await import('../../packages/finance/reconcile.ts');
  const { balance } = await import('../../packages/ledger/index.ts');
  const path = '/api/upstream';
  const budget = () => call(path).then((v) => v.budget);
  const route = (id, expected = 200) =>
    call(`${path}/route`, { requestId: id, sku: config.sku, cents: '150' }, expected);
  const availability = () => call(`${path}/availability`);
  await route(randomUUID(), 429);
  await call(`${path}/budget`, { version: 0, cents: '450' });
  const initial = await availability();
  assert.equal(initial.rows[0].purchasable, 3);
  assert.deepEqual(
    initial.sources.map((s) => s.wallet),
    ['150', '150', '150']
  );
  for (const [i, protocol] of protocols.entries()) {
    if (i === 2) {
      assert.equal((await route(randomUUID())).state, 'rejected');
      assert.equal((await budget()).remaining, '150');
    }
    const id = randomUUID();
    assert.equal((await route(id)).state, i === 1 ? 'review' : 'unknown');
    const snapshot = await call(path);
    assert.equal(snapshot.orders.find((r) => r.requestId === id)?.source, protocol);
    assert.equal(snapshot.budget.held, '150');
    assert.equal((await availability()).rows[0].purchasable, 0);
    const [held] = await sql`select available from offers where tenant=${tenant} and sku=${config.sku}`;
    assert.equal(held.available, i);
    const recovered = await Promise.all([route(id), call(`${path}/${id}/recover`, {})]);
    for (const row of recovered) assert.deepEqual(row, { state: 'imported', requestId: id });
    assert.equal((await budget()).spent, String((i + 1) * 150));
  }
  await route(randomUUID(), 429);
  const metrics = await fetch(`https://${hosts[0]}/metrics`, {
    headers: { Authorization: `Bearer ${config.control}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.deepEqual(await metrics.json(), { issued: [1, 1, 1], quotes: 2 });
  const overview = await call(path);
  assert.equal(overview.budget.held, '0');
  assert.equal(overview.budget.remaining, '0');
  for (const secret of [...config.keys, ...config.codes])
    assert.ok(!JSON.stringify(overview).includes(secret));
  const entries = await sql`select e.cents::text,e.debit,e.credit from upstream_orders u join ledger_entries e
 on e.tenant=u.tenant::text and e.event='upstream:'||u.request_id where u.tenant=${tenant} and u.state='imported'`;
  assert.equal(entries.length, 3);
  for (const r of entries)
    assert.deepEqual(r, { cents: '150', debit: 'inventory', credit: 'upstream_wallet' });
  const cards =
    await sql`select sealed from stock_cards where tenant=${tenant} and sku=${config.sku} and order_id is null`;
  assert.equal(cards.length, 3);
  for (const card of cards) assert.ok(!config.codes.includes(card.sealed));
  assert.equal(await balance(db, tenant, 'inventory'), -450n);
  assert.equal(await balance(db, config.upstream, `wallet:${config.agent}`), 0n);
  assert.equal(await balance(db, config.upstream, 'sales'), 150n);
  for (const expected of config.codes) {
    const order = await call('/api/orders', {
      sku: config.sku,
      requestId: randomUUID(),
      expectedCents: '300',
    });
    await call(`/api/orders/${order.id}/claim`, {});
    const card = await call(`/api/orders/${order.id}/card`);
    assert.ok(card.code === expected, '实际交付与供应商不一致');
  }
  assert.equal(await balance(db, tenant, 'inventory'), 0n);
  assert.equal(await balance(db, tenant, 'cost_of_sales'), -450n);
  assert.equal(await balance(db, tenant, 'sales'), 900n);
  await db.transaction(
    async (tx) => {
      for (const owner of [tenant, config.upstream]) assert.equal((await inspect(tx, owner)).count, 0);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
