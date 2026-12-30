import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance, post } from '../ledger/index.ts';
import { incidents } from '../operations/desk.ts';
import { storefront } from '../sites/index.ts';
import { cancelCheckout, openCheckout } from './checkout.ts';
import { allocateFunds } from './funds.ts';
import { buy } from './index.ts';
import {
  accept,
  invitation,
  partnershipList,
  priceDecision,
  propose,
  settleBooks,
  shopEconomy,
  supplyReturn,
  syncListing,
  terminate,
} from './partnerships.ts';
import { previewSale } from './promotions.ts';
import { snapshot } from './read.ts';
import { listingReadiness } from './readiness.ts';
import { applyDuePrices } from './supply-price.ts';
import { preparePayment, receive } from './tenders.ts';

async function setup() {
  if (!process.env.ACCT_TEST_URL) throw new Error('缺少隔离测试库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 2 });
  const target = new URL(process.env.ACCT_TEST_URL);
  target.username = 'accthub_runtime';
  target.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
  const runtime = postgres(target.href, { max: 3 });
  const db = platformDatabase(drizzle(runtime));
  const scoped = tenantDatabase(drizzle(runtime));
  const close = async () => {
    await runtime.end();
    await client.end();
  };
  const shop = () => ({
    tenant: randomUUID(),
    buyer: randomUUID(),
    role: 'admin' as const,
    agent: randomUUID(),
  });
  const root = shop(),
    a = shop(),
    b = shop();
  const customer = { tenant: root.tenant, buyer: randomUUID() },
    source = randomUUID();
  const expires = new Date(Date.now() + 86400000).toISOString();
  try {
    for (const s of [root, a, b]) {
      await client`insert into tenants(tenant,slug) values(${s.tenant},${s.tenant})`;
      await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${s.tenant},${s.buyer},'owner@example.org','admin','-')`;
      if (s !== root) {
        await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${root.tenant},${s.agent},${`${s.agent}@example.org`},'agent','-')`;
        await client`insert into branches(parent,agent,branch,administrator) values(${root.tenant},${s.agent},${s.tenant},${s.buyer})`;
        await client`insert into listing_policies(tenant,branch,mode,actor,version) values(${root.tenant},${s.tenant},'auto',${root.buyer},1)`;
      }
    }
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${root.tenant},${customer.buyer},'shopper@example.org','-')`;
    await client`insert into offers(tenant,sku,title,instant,available,price,cost) values(${a.tenant},${source},'供货',true,2,6000,3000)`;
    async function sign(
      s: typeof a,
      t: typeof a,
      sku: string,
      cents: string,
      price: string,
      depth = 0,
      version = 1,
      extraDays = 0
    ) {
      const contract = invitation.parse({
        retailer: t.tenant,
        source: sku,
        units: 1,
        cents,
        depth,
        expires,
        responseHours: 2,
        refundDays: 5,
      });
      await propose(db, s, contract);
      const [row] =
        await client`select id from supply_agreements where supplier=${s.tenant} and retailer=${t.tenant} and state='pending'`;
      const input = { version, title: '销售', price, extraDays };
      await expect(accept(db, s, row.id, input)).rejects.toThrow('NOT_FOUND');
      await Promise.all([accept(db, t, row.id, input), accept(db, t, row.id, input)]);
      const [offer] = await client`select sku from supply_agreements where id=${row.id} and state='active'`;
      return { id: String(row.id), sku: String(offer.sku), version };
    }
    return { client, db, scoped, close, root, a, b, customer, source, sign };
  } catch (e) {
    await close();
    throw e;
  }
}

it('调价须双方确认，生效点后停机不再接旧价单，并发执行只改一次且亏损停售', async () => {
  const { client, db, close, root, a, b, source, sign } = await setup();
  try {
    const { id, sku } = await sign(a, root, source, '5000', '6500');
    const check = () => listingReadiness(db, root, sku, ['alipay'], async () => undefined);
    expect(await check()).toMatchObject({ status: 'stop', reasons: ['capital'], stock: 1, capacity: 0 });
    expect(await shopEconomy(db, root, 30)).toMatchObject({
      gap: '5000',
      available: '0',
      affected: 1,
      profit: '0',
    });
    await expect(shopEconomy(db, { ...root, role: 'member' }, 30)).rejects.toThrow('FORBIDDEN');
    await expect(listingReadiness(db, b, sku, [], async () => undefined)).rejects.toThrow('NOT_FOUND');
    await post(db, root.tenant, `fund:${root.buyer}`, 'cash', `wallet:${root.buyer}`, 6500n);
    expect(await check()).toMatchObject({ status: 'ready', stock: 1, capacity: 1 });
    const quote = {
      action: 'quote' as const,
      prior: '5000',
      cents: '7000',
      starts: new Date(Date.now() + 3600000).toISOString(),
    };
    await expect(priceDecision(db, root, id, quote)).rejects.toThrow('FORBIDDEN');
    await priceDecision(db, a, id, quote);
    const [revision] = await client`select id from supply_price_changes where agreement=${id}`;
    const cmd = { action: 'approve' as const, id: String(revision.id) };
    await expect(priceDecision(db, a, id, cmd)).rejects.toThrow('FORBIDDEN');
    await expect(priceDecision(db, b, id, cmd)).rejects.toThrow('STALE');
    expect((await partnershipList(db, root)).contracts[0].adjustment).toMatchObject({
      spread: '-500',
      state: 'pending',
    });
    expect((await partnershipList(db, a)).contracts[0].adjustment).toMatchObject({ spread: null });
    await priceDecision(db, root, id, cmd);
    await expect(priceDecision(db, root, id, cmd)).rejects.toThrow('STALE');
    await applyDuePrices(db, root.tenant);
    expect(await check()).toMatchObject({ status: 'ready', capacity: 1 });
    await client`update supply_price_changes set starts=now()-interval '1 minute' where agreement=${id}`;
    await client`update supply_agreements set expires=now()-interval '1 minute' where id=${id}`;
    expect(await check()).toMatchObject({ status: 'stop', capacity: 0 });
    const [before] = await client`select version from offers where tenant=${root.tenant} and sku=${sku}`;
    await Promise.all([applyDuePrices(db, root.tenant), applyDuePrices(db, a.tenant)]);
    expect(
      await client`select published,price::text,cost::text,version from offers where tenant=${root.tenant} and sku=${sku}`
    ).toMatchObject([{ published: false, price: '6500', cost: '7000', version: Number(before.version) + 1 }]);
    expect(await client`select state from supply_price_changes where agreement=${id}`).toMatchObject([
      { state: 'paused' },
    ]);
    // 新成本 70 元既高于标价 65 元，也超过独立经营余额 65 元，两项均应提示。
    expect(await check()).toMatchObject({ status: 'stop', reasons: ['loss', 'capital'], capacity: 0 });
  } finally {
    await close();
  }
});

it('立即调价不改变已预留的采购成本与履约', async () => {
  const { client, db, scoped, close, root, a, customer, source, sign } = await setup();
  try {
    const { id, sku } = await sign(a, root, source, '5000', '6500');
    for (const actor of [root, customer])
      await post(db, root.tenant, `fund:${actor.buyer}`, 'cash', `wallet:${actor.buyer}`, 6500n);
    const input = { sku, instant: true, requestId: randomUUID(), expectedCents: '6500' };
    await withTenant(root.tenant, () => openCheckout(scoped, customer, input));
    expect(await shopEconomy(db, root, 7)).toMatchObject({
      available: '1500',
      frozen: '5000',
      profit: '0',
      gap: '0',
    });
    await priceDecision(db, a, id, { action: 'quote', prior: '5000', cents: '5100', starts: null });
    const [revision] = await client`select id from supply_price_changes where agreement=${id}`;
    await priceDecision(db, root, id, { action: 'approve', id: String(revision.id) });
    const order = await withTenant(root.tenant, () => buy(scoped, customer, input));
    expect(order.state).toBe('claimed');
    expect(
      await client`select cost::text from purchases where id=${order.id} and tenant=${root.tenant}`
    ).toMatchObject([{ cost: '5000' }]);
    expect(
      await client`select cost::text from offers where tenant=${root.tenant} and sku=${sku}`
    ).toMatchObject([{ cost: '5100' }]);
    expect(await shopEconomy(db, root, 7)).toMatchObject({
      sales: '6500',
      merchandise: '5000',
      profit: '1500',
      frozen: '0',
      topups: '0',
      payable: '5000',
    });
    expect(await shopEconomy(db, a, 90)).toMatchObject({ sales: '5000', profit: '2000', receivable: '5000' });
    expect(await inspect(db, root.tenant)).toMatchObject({ count: 0 });
  } finally {
    await close();
  }
});

it('同级签约与主站反向采购，50、65、90 逐层核算，撤权后继续完成原预留且仅有一笔交付', async () => {
  const { client, db, scoped, close, root, a, b, customer, source, sign } = await setup();
  try {
    const first = await sign(a, b, source, '5000', '6500', 1, 1, 3);
    expect((await partnershipList(db, b)).contracts[0]).toMatchObject({
      responseHours: 2,
      refundDays: 5,
      extraDays: 3,
    });
    expect(
      await client`select warranty_days from offers where tenant=${b.tenant} and sku=${first.sku}`
    ).toMatchObject([{ warranty_days: 10 }]);
    const second = await sign(b, root, first.sku, '6500', '9000');
    const cmd = { sku: second.sku, instant: true, expectedCents: '9000', requestId: randomUUID() };
    const call = <T>(fn: () => Promise<T>) => withTenant(root.tenant, fn);
    const fund = (id: string, n: bigint) => post(db, root.tenant, `fund:${id}`, 'cash', `wallet:${id}`, n);
    await fund(root.buyer, 6500n);
    await fund(customer.buyer, 9000n);
    await expect(call(() => openCheckout(scoped, customer, cmd))).rejects.toThrow();
    expect(await balance(db, root.tenant, `wallet:${root.buyer}`)).toBe(6500n);
    expect(await client`select id from supply_steps where tenant=${root.tenant}`).toHaveLength(0);
    const other = randomUUID(),
      admin = randomUUID();
    await client`insert into tenants(tenant,slug) values(${other},${other})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${other},${admin},'other@example.org','-','admin')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${root.tenant},${b.agent},${other},${admin})`;
    await fund(b.agent, 5000n);
    await expect(call(() => openCheckout(scoped, customer, cmd))).rejects.toThrow();
    await allocateFunds(
      db,
      { tenant: root.tenant, buyer: b.agent, role: 'agent' },
      { branch: b.tenant, cents: '5000', revision: 0 }
    );
    const capital = async () =>
      (await client`select cents::text from branch_capital where branch=${b.tenant}`)[0].cents;

    await call(() => openCheckout(scoped, customer, cmd));
    await call(() => cancelCheckout(scoped, customer, cmd.requestId));
    expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(5000n);
    expect(
      await client`select available from offers where tenant=${a.tenant} and sku=${source}`
    ).toMatchObject([{ available: 2 }]);
    const active = { ...cmd, requestId: randomUUID() };
    await call(() => openCheckout(scoped, customer, active));
    expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(0n);
    expect(await balance(db, root.tenant, `wallet:${root.buyer}`)).toBe(0n);
    expect((await partnershipList(db, b)).contracts.every((r) => r.stock === 0)).toBe(true);
    await terminate(db, a, first.id, { version: 1 });
    const [one, two] = await call(() =>
      Promise.all([buy(scoped, customer, active), buy(scoped, customer, active)])
    );
    expect(one.id).toEqual(two.id);
    expect(one.state).toBe('claimed');
    await expect(
      call(() => openCheckout(scoped, customer, { ...cmd, requestId: randomUUID() }))
    ).rejects.toThrow('SOLD_OUT');
    expect(
      await client`select available from offers where tenant=${a.tenant} and sku=${source}`
    ).toMatchObject([{ available: 1 }]);
    expect(
      await client`select id from purchases where tenant in (${a.tenant},${b.tenant},${root.tenant})`
    ).toHaveLength(1);
    expect(
      await client`select id from supply_steps where tenant=${root.tenant} and state='earned'`
    ).toHaveLength(2);
    expect(await client`select branch from branches where parent=${root.tenant}`).toHaveLength(3);
    expect(await capital()).toBe('0');
    for (const [tenant, profit] of [
      [a.tenant, 2000n],
      [b.tenant, 1500n],
      [root.tenant, 2500n],
    ] as const) {
      expect((await balance(db, tenant, 'sales')) + (await balance(db, tenant, 'cost_of_sales'))).toBe(
        profit
      );
      expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
    }
    const [step] =
      await client`select id from supply_steps where tenant=${root.tenant} and retailer=${b.tenant} and state='earned'`;
    const request = () => supplyReturn(db, b, step.id, { revision: 1, cents: '2100', action: 'request' });
    const approve = () => supplyReturn(db, a, step.id, { revision: 1, cents: '2100', action: 'approve' });
    await expect(approve()).rejects.toThrow('STALE');
    await expect(
      supplyReturn(db, root, step.id, { revision: 1, cents: '5000', action: 'request' })
    ).rejects.toThrow('FORBIDDEN');
    await client`update supply_steps set earned_at=now()-interval '6 days' where id=${step.id}`;
    await expect(request()).rejects.toThrow('STALE');
    await client`update supply_steps set earned_at=now()-interval '4 days' where id=${step.id}`;
    await Promise.all([request(), request()]);
    expect((await partnershipList(db, a)).orders.find((o) => o.id === step.id)).toMatchObject({
      overdue: false,
    });
    const routed = async (shop: typeof a) =>
      (await incidents(db, shop.tenant, { page: 1, kind: 'supply' })).items.find(
        (r) => r.ref === `return:${step.id}`
      );
    expect(await routed(a)).toMatchObject({ routing: { type: 'procurement', actionable: true } });
    expect(await routed(b)).toMatchObject({ routing: { type: 'procurement', actionable: false } });
    expect(await routed(root)).toBeUndefined();
    await expect(
      supplyReturn(db, b, step.id, { revision: 1, cents: '5000', action: 'approve' })
    ).rejects.toThrow('FORBIDDEN');
    await Promise.all([approve(), approve()]);
    expect(await routed(a)).toBeUndefined();
    expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(2100n);
    expect(await capital()).toBe('2100');
    const secondPart = { revision: 2, cents: '2900' };
    await expect(
      supplyReturn(db, b, step.id, { ...secondPart, action: 'request', cents: '2901' })
    ).rejects.toThrow('STALE');
    await supplyReturn(db, b, step.id, { ...secondPart, action: 'request' });
    await approve();
    expect((await partnershipList(db, a)).orders.find((o) => o.id === step.id)).toMatchObject({
      remaining: '2900',
      requested: true,
    });
    await supplyReturn(db, a, step.id, { ...secondPart, action: 'approve' });
    expect(await capital()).toBe('5000');
    await expect(
      supplyReturn(db, a, step.id, { revision: 1, cents: '5000', action: 'reject' })
    ).rejects.toThrow('STALE');
    expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(5000n);
    expect(await balance(db, root.tenant, `wallet:${root.buyer}`)).toBe(0n);
    expect(await client`select state from purchases where id=${one.id}`).toMatchObject([
      { state: 'claimed' },
    ]);
    expect(
      await client`select available from offers where tenant=${a.tenant} and sku=${source}`
    ).toMatchObject([{ available: 1 }]);
    for (const shop of [root, a, b]) expect(await inspect(db, shop.tenant)).toMatchObject({ count: 0 });
  } finally {
    await close();
  }
});

it('默认禁止二次转供，重新签约不覆盖旧版本，循环、越级、异店撤约均拒绝', async () => {
  const { db, close, root, a, b, source, sign } = await setup();
  try {
    const first = await sign(a, b, source, '5000', '6500');
    await expect(sign(b, root, first.sku, '6500', '9000')).rejects.toThrow('FORBIDDEN');
    await expect(terminate(db, root, first.id, { version: 1 })).rejects.toThrow('NOT_FOUND');
    await terminate(db, b, first.id, { version: 1 });
    const next = await sign(a, b, source, '5000', '6500', 1, 2);
    await expect(sign(b, a, next.sku, '6500', '9000')).rejects.toThrow('INVALID');
    await expect(sign(b, root, next.sku, '6500', '9000', 1)).rejects.toThrow('FORBIDDEN');
    expect((await partnershipList(db, a)).contracts.map((r) => [r.version, r.state])).toEqual([
      [2, 'active'],
      [1, 'ended'],
    ]);
  } finally {
    await close();
  }
});
it('余额不足先确认平台代收，交付抵扣供货与费用，采购退款只调整店间往来', async () => {
  const { db, client, scoped, close, root, a, b, customer, source, sign } = await setup();
  try {
    const { sku } = await sign(a, b, source, '5000', '6500');
    const tenant = b.tenant,
      buyer = customer.buyer,
      actor = { tenant, buyer };
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},'member@example.org','-')`;
    await client`insert into collection_rules(tenant,branch,actor,merchant,revision,standby) values(${root.tenant},${tenant},${root.buyer},'reserve-delegated',1,true)`;
    await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${root.tenant},${root.buyer},200,0,1,true)`;
    const input = { requestId: randomUUID(), sku, instant: true, expectedCents: '6500' };
    const order = { ...input, collector: root.tenant, acceptStandby: true as const };
    const p = await withTenant(tenant, async () => {
      await expect(openCheckout(scoped, actor, input)).rejects.toThrow();
      const initial = { ...order, requestId: randomUUID() };
      await openCheckout(scoped, actor, initial);
      await cancelCheckout(scoped, actor, initial.requestId);
      await openCheckout(scoped, actor, order);
      return preparePayment(scoped, actor, order.requestId, { provider: 'alipay', cents: '6500' });
    });
    const wallet = () => balance(db, root.tenant, `wallet:${b.agent}`);
    expect(await wallet()).toBe(0n);
    const id = randomUUID();
    await client`insert into alipay_topups(id,tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,trade_no,paid_at)
values(${id},${tenant},${buyer},${p.requestId},'reserve-delegated','2026888838000003','2088888838000001',6500,'paid',${id},now())`;
    await db.transaction((tx) =>
      receive(tx, 'alipay', { id, tenant, buyer, request_id: p.requestId, cents: '6500' })
    );
    const payable = () => balance(db, root.tenant, `due_to:${tenant}`);
    expect(await payable()).toBe(1300n);
    expect(await balance(db, tenant, `due_from:${root.tenant}`)).toBe(-1300n);
    const [step] = await client`select id from supply_steps where tenant=${tenant} and state='earned'`;
    await supplyReturn(db, b, step.id, { revision: 1, cents: '5000', action: 'request' });
    await supplyReturn(db, a, step.id, { revision: 1, cents: '5000', action: 'approve' });
    expect(await payable()).toBe(6300n);
    const record = {
      action: 'record' as const,
      debtor: root.tenant,
      creditor: tenant,
      cents: '6300',
      reference: 'bank-101',
    };
    await expect(settleBooks(db, b, record)).rejects.toThrow('STALE');
    await expect(settleBooks(db, a, record)).rejects.toThrow('FORBIDDEN');
    await expect(settleBooks(db, root, { ...record, cents: '6301' })).rejects.toThrow('STALE');
    const firstPart = { ...record, cents: '2300' };
    await Promise.all([settleBooks(db, root, firstPart), settleBooks(db, root, firstPart)]);
    const [transfer] = (await partnershipList(db, b)).transfers;
    const confirm = { action: 'confirm' as const, id: String(transfer.id) };
    const pendingTask = async (shop: typeof b) =>
      (await incidents(db, shop.tenant, { page: 1, kind: 'finance' })).items.find(
        (r) => r.ref === `transfer:${transfer.id}`
      );
    expect(await pendingTask(b)).toMatchObject({ routing: { type: 'settlement', actionable: true } });
    expect(await pendingTask(root)).toMatchObject({ routing: { type: 'settlement', actionable: false } });
    expect(await pendingTask(a)).toBeUndefined();
    await expect(settleBooks(db, root, confirm)).rejects.toThrow('FORBIDDEN');
    await expect(settleBooks(db, root, { ...record, reference: 'bank-102' })).rejects.toThrow('STALE');
    expect(await payable()).toBe(6300n);
    await Promise.all([settleBooks(db, b, confirm), settleBooks(db, b, confirm)]);
    expect(await pendingTask(b)).toBeUndefined();
    expect(await payable()).toBe(4000n);
    await settleBooks(db, root, firstPart);
    expect(await payable()).toBe(4000n);
    await expect(settleBooks(db, root, { ...record, cents: '4001', reference: 'bank-102' })).rejects.toThrow(
      'STALE'
    );
    await settleBooks(db, root, { ...record, cents: '4000', reference: 'bank-102' });
    const last = (await partnershipList(db, b)).transfers.find((row) => row.accepted === null);
    await settleBooks(db, b, { action: 'confirm', id: String(last?.id) });
    expect(await payable()).toBe(0n);
    expect(await balance(db, tenant, `due_from:${root.tenant}`)).toBe(0n);
    expect(await balance(db, tenant, 'bank')).toBe(-6300n);
    expect(await balance(db, root.tenant, 'bank')).toBe(6300n);
    expect(await wallet()).toBe(0n);
    for (const shop of [root, a, b]) expect(await inspect(db, shop.tenant)).toMatchObject({ count: 0 });
  } finally {
    await close();
  }
});

it('游客、会员及转供方看到相同的可售上限，配额不计入自有存货', async () => {
  const { client, db, scoped, close, root, a, b, customer, source, sign } = await setup();
  try {
    const first = await sign(a, b, source, '5000', '6500', 1, 1, 3);
    expect((await partnershipList(db, b)).contracts[0]).toMatchObject({
      responseHours: 2,
      refundDays: 5,
      extraDays: 3,
    });
    expect(
      await client`select warranty_days from offers where tenant=${b.tenant} and sku=${first.sku}`
    ).toMatchObject([{ warranty_days: 10 }]);
    const second = await sign(b, root, first.sku, '6500', '9000');
    const check = async (available: number) => {
      expect((await storefront(db, root.tenant)).offers).toMatchObject([{ sku: second.sku, available }]);
      expect((await withTenant(root.tenant, () => snapshot(scoped, customer))).offers).toMatchObject([
        { sku: second.sku, available },
      ]);
      expect((await partnershipList(db, b)).products).toMatchObject([{ sku: first.sku, available }]);
    };
    await check(0);
    await post(db, root.tenant, 'capital', 'cash', `wallet:${root.buyer}`, 6500n);
    expect((await storefront(db, root.tenant)).offers).toMatchObject([{ sku: second.sku, available: 0 }]);
    await post(db, root.tenant, 'capital-agent', 'cash', `wallet:${b.agent}`, 5000n);
    await check(1);
    await client.begin(async (tx) => {
      await tx`select set_config('accthub.tenant', 'system', true)`;
      expect(
        await tx`select owned_stock(${a.tenant})::text as owned,owned_stock(${b.tenant})::text as quota`
      ).toMatchObject([{ owned: '6000', quota: '0' }]);
      await tx`select set_config('accthub.tenant', ${b.tenant}, true)`;
      expect(await tx`select saleable_stock(${a.tenant},${source}) as other`).toMatchObject([{ other: 0 }]);
    });
    await client`update offers set available=0 where tenant=${a.tenant} and sku=${source}`;
    await check(0);
    await client`update offers set available=5,cost=5500 where tenant=${a.tenant} and sku=${source}`;
    await check(0);
    await client`update offers set cost=3000 where tenant=${a.tenant} and sku=${source}`;
    await check(1);
    await client`update tenants set paused=true where tenant=${a.tenant}`;
    await check(0);
  } finally {
    await close();
  }
});

it('同步选品资料须双方版本一致，保留独立售价并重新执行重要变更审核', async () => {
  const { client, db, close, a, b, source, sign } = await setup();
  try {
    const { id, sku } = await sign(a, b, source, '5000', '6500');
    await client`update listing_policies set mode='material',version=version+1 where branch=${b.tenant}`;
    const preview = async () => {
      const [r] = (await partnershipList(db, b)).contracts;
      const v = r.preview as { local: { revision: number }; source: { revision: number } };
      return {
        version: 1,
        local: v.local.revision,
        source: v.source.revision,
        field: 'description' as const,
      };
    };
    expect((await partnershipList(db, a)).contracts[0].preview).toBeNull();
    const original = await preview();
    await client`update offers set description='更新说明',priority=0,version=version+1 where tenant=${a.tenant} and sku=${source}`;
    await expect(syncListing(db, b, id, original)).rejects.toThrow('STALE');
    const current = await preview();
    await expect(syncListing(db, a, id, current)).rejects.toThrow('NOT_FOUND');
    await syncListing(db, b, id, current);
    await syncListing(db, b, id, { ...(await preview()), field: 'priority' });
    expect(await client`select priority from offers where tenant=${b.tenant} and sku=${sku}`).toMatchObject([
      { priority: 0 },
    ]);
    await expect(syncListing(db, b, id, current)).rejects.toThrow('STALE');
    expect(
      await client`select title,description,price::text,available,published,listing_state from offers where tenant=${b.tenant} and sku=${sku}`
    ).toMatchObject([
      {
        title: '销售',
        description: '更新说明',
        price: '6500',
        available: 1,
        published: false,
        listing_state: 'pending',
      },
    ]);
    await syncListing(db, b, id, { ...(await preview()), field: 'priority', follow: true });
    await client`update offers set priority=37,version=version+1 where tenant=${a.tenant} and sku=${source}`;
    const currentOffer = async () =>
      (
        await client`select priority,follows,listing_state,price::text from offers where tenant=${b.tenant} and sku=${sku}`
      )[0];
    expect(await currentOffer()).toMatchObject({
      priority: 37,
      follows: ['priority'],
      listing_state: 'pending',
      price: '6500',
    });
    await client`update offers set priority=42,version=version+1 where tenant=${b.tenant} and sku=${sku}`;
    await client`update offers set priority=35,version=version+1 where tenant=${a.tenant} and sku=${source}`;
    expect(await currentOffer()).toMatchObject({ priority: 42, follows: [] });
    await syncListing(db, b, id, { ...(await preview()), field: 'priority', follow: true });
    await syncListing(db, b, id, { ...(await preview()), field: 'priority', follow: false });
    expect(await currentOffer()).toMatchObject({ priority: 35, follows: [] });
    const cover = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    await syncListing(db, b, id, { ...(await preview()), field: 'cover', follow: true });
    await client`update offers set cover=${cover},version=version+1 where tenant=${a.tenant} and sku=${source}`;
    const readCover = async () =>
      (await client`select cover,follows,price::text from offers where tenant=${b.tenant} and sku=${sku}`)[0];
    expect(await readCover()).toMatchObject({ cover, follows: ['cover'], price: '6500' });
    await client`update offers set cover='',version=version+1 where tenant=${b.tenant} and sku=${sku}`;
    expect(await readCover()).toMatchObject({ cover: '', follows: [] });
    await syncListing(db, b, id, { ...(await preview()), field: 'cover', follow: true });
    expect(await readCover()).toMatchObject({ cover, follows: ['cover'] });
  } finally {
    await close();
  }
});

it('两种独立供货商品争用最后 72 元，只有一笔能冻结且取消不会增款', async () => {
  const { client, db, scoped, close, root, a, b, source, sign } = await setup();
  try {
    const tenant = b.tenant,
      other = randomUUID();
    await client`insert into offers(tenant,sku,title,instant,available,price,cost) values(${a.tenant},${other},'另一种授权',true,1,8000,3000)`;
    const first = await sign(a, b, source, '7000', '9000');
    const second = await sign(a, b, other, '7000', '9000');
    await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${root.tenant},${root.buyer},200,0,1,true)`;
    const buyers = [first, second].map(({ sku }) => ({
      actor: { tenant, buyer: randomUUID() },
      input: { sku, instant: true, expectedCents: '9000', requestId: randomUUID() },
    }));
    for (const { actor } of buyers)
      await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${actor.buyer},${`${actor.buyer}@example.org`},'-')`;
    const funds = async (available: bigint, held: boolean) => {
      expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(available);
      expect(await balance(db, root.tenant, `supply_pending:${b.agent}`)).toBe(held ? 7000n : 0n);
      expect(await balance(db, root.tenant, `fee_pending:${b.agent}`)).toBe(held ? 200n : 0n);
    };
    const wallet = `wallet:${b.agent}`;
    await post(db, root.tenant, `fund:${b.agent}`, 'cash', wallet, 100000n);
    await withTenant(tenant, async () => {
      const initial = { ...buyers[0].input, requestId: randomUUID() };
      await openCheckout(scoped, buyers[0].actor, initial);
      await funds(92800n, true);
      await cancelCheckout(scoped, buyers[0].actor, initial.requestId);
      await cancelCheckout(scoped, buyers[0].actor, initial.requestId);
      await funds(100000n, false);
      await post(db, root.tenant, `withdraw:${b.agent}`, wallet, 'cash', 92800n);
      const attempts = await Promise.allSettled(
        buyers.map(({ actor, input }) => openCheckout(scoped, actor, input))
      );
      expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      await funds(0n, true);
      const { actor, input } = buyers[attempts.findIndex((x) => x.status === 'fulfilled')];
      await cancelCheckout(scoped, actor, input.requestId);
      await funds(7200n, false);
    });
    expect(await client`select sku from offers where tenant=${tenant} and available=1`).toHaveLength(2);
    expect(await client`select id from supply_steps where tenant=${tenant} and state='held'`).toHaveLength(0);
  } finally {
    await close();
  }
});

it('标价资金不足但券后刚好覆盖，按最终价保留本店收款', async () => {
  const { db, client, scoped, close, root, a, b, customer, source, sign } = await setup();
  try {
    const { sku } = await sign(a, b, source, '5000', '6500');
    const tenant = b.tenant,
      buyer = customer.buyer,
      actor = { tenant, buyer };
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},'buyer@example.org','-')`;
    await client`insert into collection_rules(tenant,branch,actor,merchant,revision,standby) values(${root.tenant},${tenant},${root.buyer},'reserve-delegated',1,true)`;
    await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${root.tenant},${root.buyer},0,1000,1,true)`;
    await client`insert into coupons(tenant,code,cents,issued_by,expires_at,quota,remaining) values(${tenant},'SAVE',500,${buyer},now()+interval '1 hour',1,1)`;
    await post(db, root.tenant, 'capital', 'cash', `wallet:${b.agent}`, 5600n);
    await withTenant(tenant, async () => {
      expect((await previewSale(scoped, actor, sku)).collector).toMatchObject({
        standby: true,
        id: root.tenant,
      });
      const quote = await previewSale(scoped, actor, sku, 'SAVE');
      expect(quote.collector).toBeNull();
      const input = { requestId: randomUUID(), sku, instant: true, coupon: 'SAVE', expectedCents: '6000' };
      await openCheckout(scoped, actor, input);
      expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(0n);
      await cancelCheckout(scoped, actor, input.requestId);
      expect(await balance(db, root.tenant, `wallet:${b.agent}`)).toBe(5600n);
    });
  } finally {
    await close();
  }
});

it('成本突破协议价由供应方处理，恢复保本后双方待办同步清除', async () => {
  const { client, scoped, a, b, root, source, sign, close } = await setup();
  try {
    const { id } = await sign(a, b, source, '5000', '6500');
    const task = async (shop: typeof a) =>
      withTenant(shop.tenant, async () =>
        (await incidents(scoped, shop.tenant, { page: 1, kind: 'supply' })).items.find(
          (r) => r.ref === `terms:${id}`
        )
      );
    await client`update offers set cost=5500 where tenant=${a.tenant} and sku=${source}`;
    expect(await task(a)).toMatchObject({ routing: { type: 'terms', actionable: true } });
    expect(await task(b)).toMatchObject({ routing: { type: 'terms', actionable: false } });
    expect(await task(root)).toBeUndefined();
    await client`update offers set cost=5000 where tenant=${a.tenant} and sku=${source}`;
    expect(await task(a)).toBeUndefined();
    expect(await task(b)).toBeUndefined();
  } finally {
    await close();
  }
});
