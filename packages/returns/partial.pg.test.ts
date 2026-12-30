import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { installPartialRefunds } from '../../apps/api/partial-refunds.ts';
import { inspect } from '../finance/reconcile.ts';
import { FinanceConflict, reverse } from '../finance/reversals.ts';
import { localRows } from '../finance/statements.ts';
import { balance, post } from '../ledger/index.ts';
import { orderFunds } from '../operations/desk.ts';
import { reserveCart } from '../store/cart.ts';
import { cancelCheckout, currentCheckout, openCheckout } from '../store/checkout.ts';
import { type Actor, buy, finish } from '../store/index.ts';
import { preparePayment, receive } from '../store/tenders.ts';
import { SupportError, submit } from '../support/index.ts';
import { alipaySource, type Row, type Source } from './channels.ts';
import { recoverPartialRefunds, startPartial } from './partial.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 3 });
const db = drizzle(client);
afterAll(() => client.end());

async function fixture(mixed = true, rows: { sku: string; expectedCents: string }[] = []) {
  const tenant = randomUUID(),
    parent = randomUUID(),
    buyer = randomUUID(),
    agent = randomUUID(),
    admin = randomUUID(),
    sku = randomUUID();
  const owner = { tenant, buyer: admin, role: 'admin' as const };
  const buyerActor = { tenant, buyer, role: 'member' as const };
  const input = { sku, requestId: randomUUID(), expectedCents: '10000' };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${parent},${parent})`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash) values
 (${tenant},${buyer},'buyer@example.test','member','-'),(${tenant},${admin},'admin@example.test','admin','-'),
 (${parent},${agent},'agent@example.test','agent','-')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'退款商品',10000,1000,1)`;
  await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${agent},'commission@example.test','agent','-')`;
  await client`insert into agent_relations(tenant,buyer,parent,bps) values(${tenant},${buyer},${agent},1000)`;
  for (const i of rows)
    await client`insert into offers(tenant,sku,title,price,cost,instant,available) values(${tenant},${i.sku},'合并商品',${i.expectedCents},10,true,1)`;
  await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${admin})`;
  await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${parent},${agent},201,0,1,true)`;
  await post(db, parent, 'initial', 'cash', `wallet:${agent}`, 1000n);
  await post(db, tenant, 'initial', 'cash', `wallet:${buyer}`, mixed ? 3000n : 10000n);
  await openCheckout(db, buyerActor, input);
  const merchant = `m-${tenant}`,
    platform = String(1000000000000000n + BigInt(`0x${tenant.replaceAll('-', '').slice(0, 12)}`)),
    trade = randomUUID().replaceAll('-', ''),
    topup = randomUUID();
  if (mixed) {
    const { requestId } = await preparePayment(db, buyerActor, input.requestId, {
      provider: 'alipay',
      cents: '7000',
    });
    await client`insert into alipay_topups(id,tenant,buyer,merchant,request_id,cents,state,trade_no,paid_at,app_id,seller_id)
   values(${topup},${tenant},${buyer},${merchant},${requestId},7000,'paid',${trade},now(),${platform},'2088000000000001')`;
    await db.transaction((tx) =>
      receive(tx, 'alipay', { tenant, buyer, id: topup, request_id: requestId, cents: '7000' })
    );
  } else await buy(db, buyerActor, input);
  const [order] = await client`select id from purchases where tenant=${tenant}`;
  await finish(db, buyerActor, order.id, 'claimed');
  let result: 'failed' | 'succeeded' | null = null;
  const send = vi.fn(async (_row: Row) => {
    throw new Error('创建回执丢失');
  });
  const source: Source = {
    tenant,
    merchant,
    platform,
    payee: '2088000000000001',
    provider: 'alipay',
    partialRefunds: true,
    send,
    query: async (row) => (result ? { receipt: row.request_no, state: result } : null),
  };
  function mount(actor: Actor = owner, channel = source) {
    const app = new Hono<{ Variables: { actor: Actor } }>();
    app.use('/api/*', async (c, next) => {
      c.set('actor', actor);
      await next();
    });
    installPartialRefunds(app, db, [], [channel]);
    const path = `/api/orders/${order.id}/partial-refunds`;
    return {
      history: () => app.request(path),
      refund: (cents: string, expectedRefunded = '0', requestId = randomUUID()) =>
        app.request(path, {
          method: 'POST',
          body: JSON.stringify({ cents, expectedRefunded, requestId, reason: '按原支付退款' }),
        }),
      check: (id: string) => app.request(`/api/partial-refunds/${id}/check`, { method: 'POST' }),
    };
  }
  return {
    mount,
    owner,
    source,
    buyerActor,
    send,
    trade,
    tenant,
    parent,
    agent,
    buyer,
    order: order.id,
    resolve: (state: 'succeeded' | 'failed' | null) => {
      result = state;
    },
  };
}

it('混合支付原单验款，超时与重启只查原申请，退款冻结与整退互斥，累计退清联动服务费', async () => {
  const f = await fixture(),
    api = f.mount(),
    id = randomUUID();
  expect((await f.mount(f.buyerActor).refund('1')).status).toBe(403);
  const staff = { ...f.owner, duty: 'audit' as const };
  expect((await f.mount(staff).refund('1')).status).toBe(403);
  expect((await f.mount(staff).history()).status).toBe(404);
  expect((await f.mount({ ...f.buyerActor, buyer: f.agent }).history()).status).toBe(404);
  expect((await f.mount(f.owner, { ...f.source, merchant: 'other' }).refund('5000')).status).toBe(409);
  await Promise.all([api.refund('5000', '0', id), api.refund('5000', '0', id)]);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send.mock.calls[0][0]).toMatchObject({ cents: '3500', originalCents: '7000', trade_no: f.trade });
  expect(await (await api.history()).json()).toMatchObject({
    held: '5000',
    available: '5000',
    refunded: '0',
    canRefund: false,
  });
  expect((await api.refund('2000')).status).toBe(409);
  await expect(reverse(db, f.owner, f.order, '重复整退')).rejects.toThrow(FinanceConflict);
  expect(await balance(db, f.tenant, `wallet:${f.buyer}`)).toBe(0n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
  await client`update partial_refunds set next_check=now() where tenant=${f.tenant}`;
  f.resolve('succeeded');
  await Promise.all([recoverPartialRefunds(db, [], [f.source]), api.check(id)]);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(await balance(db, f.tenant, `wallet:${f.buyer}`)).toBe(1500n);
  expect(await balance(db, f.tenant, 'commission')).toBe(-440n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
  expect(await balance(db, f.parent, 'fee_income')).toBe(101n);
  expect((await api.refund('5000')).status).toBe(409);
  expect((await api.refund('5001', '5000')).status).toBe(409);
  f.resolve('failed');
  expect(await (await api.refund('5000', '5000')).json()).toMatchObject({
    held: '0',
    available: '5000',
    refunded: '5000',
  });
  f.resolve('succeeded');
  expect(await (await api.refund('5000', '5000')).json()).toMatchObject({
    held: '0',
    available: '0',
    refunded: '10000',
  });
  expect(await balance(db, f.tenant, `wallet:${f.buyer}`)).toBe(3000n);
  expect(await balance(db, f.tenant, 'commission')).toBe(0n);
  const payments = await localRows(db, f.tenant, new Date().toISOString().slice(0, 10), 'alipay');
  expect(payments.filter((p) => p.kind === 'refund').map((p) => p.cents)).toEqual(['3500', '3500']);
  expect(new Set(payments.map((p) => p.topup)).size).toBe(1);
  expect(await balance(db, f.tenant, 'alipay_clearance')).toBe(0n);
  expect(await balance(db, f.parent, `wallet:${f.agent}`)).toBe(1000n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
  expect((await inspect(db, f.parent)).count).toBe(0);
});

it('一分钱尾差按累计金额分配，钱包与渠道均不超额', async () => {
  const f = await fixture(),
    api = f.mount();
  f.resolve('succeeded');
  expect(await (await api.refund('1')).json()).toMatchObject({
    history: [{ wallet: '1', channel: '0', state: 'succeeded' }],
  });
  expect(f.send).not.toHaveBeenCalled();
  expect(await (await api.refund('9999', '1')).json()).toMatchObject({ available: '0' });
  expect(f.send.mock.calls[0][0].cents).toBe('7000');
  expect((await inspect(db, f.tenant)).count).toBe(0);
});

it('售后补偿与分次退款双向互斥，先提交的结果占用订单', async () => {
  for (const refundFirst of [true, false]) {
    const f = await fixture(false),
      api = f.mount();
    await submit(db, f.buyerActor, {
      orderId: f.order,
      revision: 0,
      action: 'message',
      body: '请求处理订单',
    });
    const credit = () =>
      submit(db, f.owner, {
        orderId: f.order,
        revision: 1,
        action: 'close',
        decision: 'credit',
        creditCents: '20',
        body: '补偿二十分',
      });
    if (refundFirst) {
      expect((await api.refund('20')).status).toBe(200);
      await expect(credit()).rejects.toThrow(SupportError);
    } else {
      await credit();
      expect((await api.refund('20')).status).toBe(409);
    }
    expect(await balance(db, f.tenant, `wallet:${f.buyer}`)).toBe(20n);
    expect((await inspect(db, f.tenant)).count).toBe(0);
  }
});

it('纯钱包分次退款同步完成，并发同金额不同申请仅一个可用原报价', async () => {
  const f = await fixture(false),
    api = f.mount();
  const responses = await Promise.all([api.refund('4000'), api.refund('4000')]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await api.refund('6000', '4000')).json()).toMatchObject({ refunded: '10000' });
  expect(await balance(db, f.tenant, `wallet:${f.buyer}`)).toBe(10000n);
  expect(f.send).not.toHaveBeenCalled();
  expect((await inspect(db, f.tenant)).count).toBe(0);
});

it('支付宝分次退款分别校验原支付总额和本次实退额，错误回执只查原单', async () => {
  const f = await fixture(),
    id = randomUUID();
  let total = '69.99',
    amount = '35.00';
  const call = vi.fn(async (method: string, body: Record<string, string>) =>
    method === 'refund'
      ? {}
      : { ...body, refund_status: 'REFUND_SUCCESS', total_amount: total, refund_amount: amount }
  );
  const api = f.mount(
    f.owner,
    alipaySource({
      tenant: f.tenant,
      merchant: f.source.merchant,
      active: false,
      app: f.source.platform,
      seller: f.source.payee,
      origin: 'https://shop.example.test',
      call,
      verify: () => false,
    })
  );
  expect(await (await api.refund('5000', '0', id)).json()).toMatchObject({ held: '5000', refunded: '0' });
  total = '70.00';
  amount = '35.01';
  expect(await (await api.check(id)).json()).toMatchObject({ held: '5000', refunded: '0' });
  amount = '35.00';
  expect(await (await api.check(id)).json()).toMatchObject({ held: '0', refunded: '5000' });
  expect(call.mock.calls.filter(([method]) => method === 'refund')).toHaveLength(1);
  expect(new Set(call.mock.calls.map(([, body]) => body.out_request_no)).size).toBe(1);
  expect((await inspect(db, f.tenant)).count).toBe(0);
});

it('同商户合并收款，取消释放整组，一笔回执按行分摊费用及原路退款', async () => {
  const rows = [501, 302]
    .map((price) => ({
      sku: randomUUID(),
      expectedCents: String(price),
      instant: true,
      requestId: randomUUID(),
    }))
    .sort((x, y) => x.sku.localeCompare(y.sku));
  const f = await fixture(false, rows),
    { tenant, buyer, buyerActor: a, source } = f;
  const cancelled = rows.map((i) => ({ ...i, requestId: randomUUID() }));
  await reserveCart(db, a, { items: cancelled });
  await cancelCheckout(db, a, cancelled[1].requestId);
  expect(await currentCheckout(db, a)).toBeNull();
  const head = rows[0].requestId;
  for (const result of await Promise.all([
    reserveCart(db, a, { items: rows }),
    reserveCart(db, a, { items: [...rows].reverse() }),
  ]))
    expect(result).toMatchObject({ requestId: head, expectedCents: '803' });
  await expect(buy(db, a, rows[1])).rejects.toThrow('INVALID');
  await expect(
    preparePayment(db, a, rows[1].requestId, { provider: 'alipay', cents: '803' })
  ).rejects.toThrow();
  await expect(preparePayment(db, a, head, { provider: 'alipay', cents: '501' })).rejects.toThrow();
  vi.stubEnv('CHECKOUT_FEE_BPS_ALIPAY', '100');
  const pay = await preparePayment(db, a, head, { provider: 'alipay', cents: '803' }).finally(() =>
    vi.unstubAllEnvs()
  );
  const id = randomUUID(),
    trade = randomUUID().replaceAll('-', '');
  await client`insert into alipay_topups(id,tenant,buyer,merchant,request_id,cents,state,trade_no,paid_at,app_id,seller_id)
 values(${id},${tenant},${buyer},${source.merchant},${pay.requestId},803,'paid',${trade},now(),${source.platform},'2088000000000001')`;
  await db.transaction((tx) =>
    receive(tx, 'alipay', { tenant, buyer, id, request_id: pay.requestId, cents: '803' })
  );
  const sales =
    await client`select id,price::text,estimated_fee::int as fee,state from purchases where tenant=${tenant} and request_id in (${head},${rows[1].requestId}) order by sku`;
  expect(sales.map((r) => r.state)).toEqual(['claimed', 'claimed']);
  expect(sales[0].fee + sales[1].fee).toBe(9);
  await client`insert into processing_fees(tenant,channel,reference,topup,kind,cents)
  values(${tenant},'alipay',${trade},${id},'payment',9)`;
  for (const sale of sales) {
    const facts = await orderFunds(db, tenant, sale.id);
    expect(facts?.order).toMatchObject({ processing: String(sale.fee), channelTotal: '803', cart: head });
    const [share] =
      await client`select coalesce(sum(cents),0)::text as amount from commission_plan where tenant=${tenant} and purchase=${sale.id}`;
    expect(facts?.order.fee).toBe('201');
    expect(facts?.entries[0].contribution).toBe(
      String(
        BigInt(sale.price) -
          BigInt(String(facts?.order.cost)) -
          BigInt(sale.fee) -
          201n -
          BigInt(share.amount)
      )
    );
  }
  const send = vi.fn(async (r: Row) => ({ state: 'succeeded' as const, receipt: r.request_no }));
  for (const sale of sales) {
    await expect(reverse(db, f.owner, sale.id, '错误整退')).rejects.toThrow(FinanceConflict);
    await startPartial(
      db,
      f.owner,
      sale.id,
      { cents: sale.price, expectedRefunded: '0', requestId: randomUUID(), reason: '逐单退回' },
      { providers: [], channels: [{ ...source, send }] }
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ originalCents: '803', cents: sale.price, trade_no: trade })
    );
    expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
  }
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
});
