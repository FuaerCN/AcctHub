import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const topic = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ids = { TRC20: '0x2b6653dc', ERC20: '0x1', BEP20: '0x38' };
const address = (c) => `0x${c.repeat(40)}`;
const networks = Object.keys(ids).map((network) => ({
  network,
  rpc: `https://${network.toLowerCase()}.lab.test`,
  address: network === 'TRC20' ? 'TRXcKoEvHr6Y38VMcDYGBEYKznvH3XUX4g' : address('a'),
  contract: network === 'TRC20' ? 'TT5rFsXYCrnzdE2q1WdR9F2SuVY59A4hoM' : address('b'),
  cnyRate: '6.0000',
  confirmations: 3,
}));
const payer = (network) => (network === 'TRC20' ? 'TUe6BwpA7sVTDKaJQoia7FWZpC9sK8WM2t' : address('c'));
const txid = () => randomBytes(32).toString('hex');
const hex = (n) => `0x${n.toString(16)}`;

// 节点只返回实验中登记过的交易，金额按各网络最小单位给出。
function transfer(row, reverse) {
  const tron = row.network === 'TRC20';
  const prefix = tron ? '' : '0x';
  const word = (c) => prefix + c.repeat(40).padStart(64, '0');
  const beneficiary = reverse ? (row.mode === 'wrong-recipient' ? 'd' : 'c') : 'a';
  const amount = BigInt(row.units) * 10n ** (row.network === 'BEP20' ? 14n : 2n);
  return {
    address: prefix + 'b'.repeat(40),
    topics: [prefix + topic, word(reverse ? 'a' : 'c'), word(beneficiary)],
    data: prefix + (row.mode === 'wrong-amount' ? amount + 1n : amount).toString(16).padStart(64, '0'),
    transactionHash: tron ? undefined : `0x${reverse ? row.refundHash : row.deposit}`,
  };
}

const gateway = 'https://custody.lab.test';
export const hosts = [
  'api.coingecko.com',
  new URL(gateway).hostname,
  ...networks.map(({ rpc }) => new URL(rpc).hostname),
];
export async function configure() {
  const config = { token: txid(), price: txid(), control: txid() };
  return {
    config,
    env: {
      USDT_NETWORKS: JSON.stringify(networks),
      USDT_CUSTODY_ORIGIN: gateway,
      USDT_CUSTODY_TOKEN: config.token,
      COINGECKO_DEMO_KEY: config.price,
    },
  };
}

let stale = true,
  quotes = 0,
  current;
const records = new Map();

function node(network, path, body) {
  const tron = network === 'TRC20';
  const rpc = (result) => Response.json({ jsonrpc: '2.0', id: 1, result });
  const row = records.get(current);
  assert.equal(network, row.network);
  if (row.mode === 'offline') {
    row.outages++;
    return Response.json({ error: '节点维护中' }, { status: 503 });
  }
  const head = row.mode === 'early' ? 101 : 102;
  const timestamp = Math.floor(Date.now() / 1000);
  const blockHash = `0x${'4'.repeat(64)}`;
  if (tron && path === '/walletsolidity/getnowblock') {
    assert.deepEqual(body, {});
    return Response.json({ block_header: { raw_data: { number: head } } });
  }
  if (!tron || path === '/jsonrpc') {
    assert.equal(path, tron ? '/jsonrpc' : '/');
    assert.equal(body.id, 1);
    assert.equal(body.jsonrpc, '2.0');
    switch (body.method) {
      case 'eth_chainId':
        assert.deepEqual(body.params, []);
        return rpc(ids[network]);
      case 'eth_blockNumber':
        assert.deepEqual(body.params, []);
        return rpc(hex(head));
      case 'eth_getBlockByNumber':
        assert.deepEqual(body.params, ['0x64', false]);
        return rpc({
          number: '0x64',
          hash: row.mode === 'reorg' ? `0x${'5'.repeat(64)}` : blockHash,
          timestamp: hex(timestamp),
        });
      default:
        assert.equal(body.method, 'eth_getTransactionReceipt');
    }
  } else assert.equal(path, '/walletsolidity/gettransactioninfobyid');
  const hash = tron ? body.value : body.params[0].slice(2);
  const reverse = hash === row.refundHash;
  if (!reverse) assert.equal(hash, row.deposit);
  if (!tron) assert.deepEqual(body.params, [`0x${hash}`]);
  row.proofs.push(row.mode);
  const event = transfer(row, reverse);
  if (tron)
    return Response.json({
      id: hash,
      receipt: { result: 'SUCCESS' },
      log: [event],
      blockNumber: 100,
      blockTimeStamp: timestamp * 1000,
    });
  return rpc({ transactionHash: `0x${hash}`, blockHash, blockNumber: '0x64', status: '0x1', logs: [event] });
}

// 托管模拟器和业务进程分离，实验控制面只接受驱动持有的随机令牌。
export async function handle(request, config) {
  const url = new URL(request.url);
  const path = url.pathname;
  const auth = request.headers.get('authorization');
  if (url.hostname === 'api.coingecko.com') {
    assert.equal(request.method, 'GET');
    assert.equal(path, '/api/v3/simple/price');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      ids: 'tether',
      vs_currencies: 'cny',
      precision: '4',
      include_last_updated_at: 'true',
    });
    assert.equal(request.headers.get('x-cg-demo-api-key'), config.price);
    quotes++;
    return Response.json({
      tether: { cny: 7.2567, last_updated_at: Math.floor(Date.now() / 1000) - (stale ? 300 : 0) },
    });
  }
  if (url.origin !== gateway) {
    const chain = networks.find((n) => n.rpc === url.origin);
    assert.ok(chain);
    assert.equal(request.method, 'POST');
    return node(chain.network, path, await request.json());
  }
  if (path === '/control') {
    assert.equal(auth, `Bearer ${config.control}`);
    const command = await request.json();
    if (command.details) {
      current = command.details.id;
      records.set(current, {
        ...command.details,
        refundHash: txid(),
        posts: 0,
        outages: 0,
        queries: [],
        proofs: [],
      });
    }
    if (command.stale !== undefined) stale = command.stale;
    const row = records.get(current);
    if (command.mode) row.mode = command.mode;
    return Response.json({ quotes, row });
  }
  assert.equal(auth, `Bearer ${config.token}`);
  if (request.method === 'POST') {
    assert.equal(path, '/v1/refunds');
    const details = await request.json();
    const row = records.get(details.id);
    row.posts++;
    assert.equal(request.headers.get('idempotency-key'), details.id);
    row.submitted = details;
    // 模拟托管已经接单，本次提交却只收到网关错误。
    return Response.json({ state: 'unknown' }, { status: 503 });
  }
  assert.equal(request.method, 'GET');
  const id = path.slice('/v1/refunds/'.length);
  assert.equal(path, `/v1/refunds/${id}`);
  const row = records.get(id);
  if (!row?.submitted) return Response.json({}, { status: 404 });
  row.queries.push(row.mode);
  if (row.mode === 'terminal' || row.mode === 'pending')
    return Response.json({
      ...row.submitted,
      state: 'failed',
      final: row.mode === 'terminal',
      broadcast: false,
      txid: null,
    });
  return Response.json({
    ...row.submitted,
    state: 'paid',
    txid: row.refundHash,
    units: row.mode === 'mismatch' ? '1' : row.units,
  });
}

export async function exercise({ tenant, sql, db, config, call, origin }) {
  const { pollUsdt } = await import('../../packages/usdt/poll.ts');
  const { issueSession } = await import('../../packages/identity/index.ts');
  const { balance } = await import('../../packages/ledger/index.ts');
  const member = randomUUID();
  await sql`INSERT INTO accounts(tenant,buyer,role,email,password_hash)
 VALUES(${tenant},${member},'member','chain-user@example.org','-')`;
  const token = await issueSession(db, tenant, member);
  async function request(path, body, expected = 200, secret = token) {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path);
    return response.json();
  }
  const user = (action = '', body, status) => request(`${origin}/api/usdt${action}`, body, status);
  const control = (data = {}) => request(`${gateway}/control`, data, 200, config.control);
  const wallet = () => balance(db, tenant, `wallet:${member}`);
  const frozen = () => balance(db, tenant, 'usdt_refund_pending');
  // 独立任务进程也可能先领取本轮任务。等待实际证据，避免误把并发领取当作漏处理。
  async function observe(read, matches, message) {
    const until = Date.now() + 5000;
    do {
      const result = await read();
      if (matches(result)) return result;
      await wait(50);
    } while (Date.now() < until);
    assert.fail(message);
  }
  assert.ok((await call('/api/usdt')).custody);
  const { networks: listed } = await user();
  assert.equal(listed.length, 3);
  assert.ok(listed.every((n) => n.live && n.automatic && !n.rpc));
  await user('/quote', { network: 'TRC20', whole: 10, requestId: randomUUID() }, 409);
  assert.equal((await user()).items.length, 0);
  assert.equal((await control({ stale: false })).quotes, 1);

  const { sku } = await call('/api/offers', {
    title: '链上订单验证',
    price: '7257',
    cost: '300',
    available: 1,
    published: true,
  });
  for (const [i, chain] of [...networks, networks[1]].entries()) {
    const { network, address, contract } = chain;
    const failure = i === networks.length;
    const checkout = failure
      ? null
      : await request(`${origin}/api/checkout`, { sku, expectedCents: '7257', requestId: randomUUID() });
    const input = checkout
      ? {
          network,
          ...(await request(`${origin}/api/checkout/${checkout.requestId}/payments`, {
            provider: 'usdt',
            method: network,
            cents: '7257',
          })),
        }
      : { network, whole: 11, requestId: randomUUID() };
    await user('/quote', input);
    if (i === 0) {
      await control({ stale: true });
      await user('/quote', input);
      await user('/quote', { ...input, cents: '7258' }, 409);
      assert.equal((await control({ stale: false })).quotes, 2);
    }
    const { items } = await user();
    assert.equal(items.length, i + 1);
    const quote = items.find((r) => r.state === 'open');
    assert.ok(quote?.automatic);
    assert.equal(quote.network, network);
    assert.equal(quote.source, 'coingecko');
    assert.equal(quote.rate, '72567');
    assert.equal(quote.units, failure ? '110001' : '99998');
    assert.equal(quote.cents, failure ? '7982' : '7257');
    const amount = BigInt(quote.cents);
    const { id, units } = quote;
    const details = {
      id,
      units,
      tenant,
      network,
      source: address,
      contract,
      destination: payer(network),
      deposit: txid(),
    };
    await control({ details, mode: 'offline' });
    const proof = { id, hash: (network === 'TRC20' ? '' : '0x') + details.deposit };
    await Promise.all([user('/proof', proof), user('/proof', proof)]);
    const history = async () => (await user()).items.find((r) => r.id === id);
    try {
      await pollUsdt(db);
    } catch (error) {
      assert.equal(error.message, 'USDT 对账未完成');
    }
    await observe(control, ({ row }) => row.outages > 0, '未收到节点请求');
    const [retry] =
      await sql`SELECT checks,next_check>now() AS deferred FROM usdt_topups WHERE tenant=${tenant} AND id=${id}`;
    assert.ok(retry.checks > 0 && retry.deferred);
    assert.equal((await history()).state, 'review');
    assert.equal(await wallet(), 0n);
    for (const mode of network === 'TRC20' ? ['early', 'wrong-amount'] : ['early', 'reorg']) {
      await control({ mode });
      await call('/api/usdt/recheck', { id });
      await pollUsdt(db);
      await observe(control, ({ row }) => row.proofs.includes(mode), mode);
      assert.equal((await history()).state, 'review');
      assert.equal(await wallet(), 0n);
    }
    await control({ mode: 'deposit' });
    await call('/api/usdt/recheck', { id });
    await Promise.all([pollUsdt(db), pollUsdt(db)]);
    const paid = await observe(history, (row) => row.state === 'paid', '未完成核单');
    await user('/proof', proof, 409);
    await call('/api/usdt/recheck', { id }, 409);
    await pollUsdt(db);
    const entries =
      await sql`SELECT cents::text FROM ledger_entries WHERE tenant=${tenant} AND event=${`usdt:${id}`}`;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].cents, quote.cents);
    assert.equal(paid.payer, details.destination);
    assert.equal(await wallet(), failure ? amount : 0n);
    if (checkout) {
      const snapshot = await request(`${origin}/api/store`);
      assert.equal(snapshot.checkout, null);
      const reserved = snapshot.orders.filter((r) => r.sku === sku && r.state === 'reserved');
      assert.equal(reserved.length, 1);
      assert.deepEqual(reserved[0].external, { provider: 'usdt', cents: '7257' });
      await request(`${origin}/api/orders/${reserved[0].id}/refund`, {});
      assert.equal(await wallet(), 0n);
      assert.equal(await balance(db, tenant, `return_due:${member}`), amount);
    }
    await user('/refund', { id }, 403);
    const refund = () => call('/api/usdt/refund', { id });
    await Promise.all([refund(), refund()]);
    const submitted = (await control()).row;
    assert.deepEqual(submitted.submitted, details);
    assert.equal(submitted.posts, 1);
    assert.equal(await wallet(), 0n);
    assert.equal(await frozen(), amount);
    async function check(mode) {
      await control({ mode });
      // 只推进任务调度时间，保留真实冻结和回执校验状态。
      await sql`UPDATE usdt_returns SET next_check=now() WHERE tenant=${tenant} AND topup=${id}`;
      await pollUsdt(db);
      const needChain = mode === 'wrong-recipient' || mode === 'success';
      const { row } = await observe(
        control,
        ({ row }) => row.queries.includes(mode) && (!needChain || row.proofs.includes(mode)),
        mode
      );
      return row;
    }
    for (const mode of failure ? ['pending'] : ['mismatch', 'wrong-recipient']) {
      const result = await check(mode);
      if (mode === 'mismatch') assert.ok(!result.proofs.includes(mode));
      assert.equal((await history()).refund, 'unknown');
      assert.equal(await frozen(), amount);
      assert.equal(await wallet(), 0n);
    }
    const final = await check(failure ? 'terminal' : 'success');
    await refund();
    const settled = await observe(history, (row) => row.refund !== 'unknown', '未完成退款核对');
    assert.equal(settled.refund, failure ? 'failed' : 'paid');
    assert.equal(settled.refundHash, failure ? null : final.refundHash);
    assert.equal((await control()).row.posts, 1);
    assert.equal(await frozen(), 0n);
    assert.equal(await wallet(), failure ? amount : 0n);
    console.info(network, failure ? '确认未广播，解冻完成' : '动态报价、核单和原路退款通过');
  }
  assert.equal((await control()).quotes, 5);
}
