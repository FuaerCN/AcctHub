import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { collectionSettings, setCollector } from '../branches/collection.ts';
import { assignPlan, saveFee } from '../branches/fees.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../database/scope.ts';
import { inspect } from '../finance/reconcile.ts';
import {
  acceptWalletRefund,
  claimAutomaticRefunds,
  matchRefundProof,
  refundQueue,
  saveRefundPolicy,
} from '../finance/refund-routing.ts';
import { reverse } from '../finance/reversals.ts';
import { balance, post } from '../ledger/index.ts';
import { confirm, gateways, parseSession } from '../payments/index.ts';
import { ReturnConflict, start } from '../returns/index.ts';
import { submit } from '../support/index.ts';
import { checkoutCart } from './cart.ts';
import { cancelCheckout, currentCheckout, expireCheckouts, openCheckout, preflight } from './checkout.ts';
import { authorizeSupply, deliverSupply } from './consignment.ts';
import { configureLimit } from './fulfillment.ts';
import { operatingFunds } from './funds.ts';
import { buy, finish } from './index.ts';
import { orderDetail, paymentIntent, paymentResults } from './journey.ts';
import { history } from './promotions.ts';
import { paymentCollector, preparePayment, receive } from './tenders.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
async function fixture() {
  const client = postgres(process.env.ACCT_TEST_URL ?? '', { max: 4 });
  const db = drizzle(client);
  const tenant = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID(),
    actor = { tenant, buyer };
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},'hold@example.org','-')`;
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'原商品',500,200,1)`;
    await client`insert into coupons(tenant,code,cents,issued_by,expires_at,quota,remaining) values(${tenant},'SAVE',100,${buyer},now()+interval '1 hour',1,1)`;
    const input = { requestId: randomUUID(), sku, coupon: 'SAVE', expectedCents: '400' };
    const stock = async () =>
      (
        await client`select available,remaining from offers join coupons using(tenant) where tenant=${tenant}`
      )[0];
    return { client, db, actor, tenant, buyer, sku, input, stock };
  } catch (error) {
    await client.end();
    throw error;
  }
}
it('同号预留仅扣一次库存和券，缺款回滚后按原价和质保快照结算', async () => {
  const { client, db, actor, tenant, buyer, input, stock } = await fixture();
  try {
    const [a, b] = await Promise.all([openCheckout(db, actor, input), openCheckout(db, actor, input)]);
    // 两次读取可能跨过整秒，核对绝对过期时间与其他不可变快照。
    const sameHold = { ...a, secondsLeft: expect.any(Number) };
    expect(b).toEqual(sameHold);
    expect(a).toMatchObject({ expectedCents: '400', warrantyDays: 7 });
    expect(await stock()).toEqual({ available: 0, remaining: 0 });
    expect(await currentCheckout(db, { tenant, buyer: randomUUID() })).toBeNull();
    await expect(openCheckout(db, actor, { ...input, requestId: randomUUID() })).rejects.toThrow('CONFLICT');
    await expect(buy(db, actor, { ...input, expectedCents: '300' })).rejects.toThrow('REQUEST_CHANGED');
    await expect(buy(db, actor, input)).rejects.toThrow();
    const current = await currentCheckout(db, actor);
    expect(current).toEqual(sameHold);
    expect(Number(current?.secondsLeft)).toBeGreaterThan(0);
    expect(Number(current?.secondsLeft)).toBeLessThanOrEqual(Number(a?.secondsLeft));
    expect(await client`select id from purchases where tenant=${tenant}`).toHaveLength(0);
    await client`update offers set title='改名',price=900,warranty_days=30 where tenant=${tenant}`;
    await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 500n);
    const [first, replay] = await Promise.all([buy(db, actor, input), buy(db, actor, input)]);
    expect(first.id).toBe(replay.id);
    expect(first).toMatchObject({ price: '400', title: '原商品' });
    expect(
      (await client`select warranty_days,discount::text from purchases where tenant=${tenant}`)[0]
    ).toEqual({ warranty_days: 7, discount: '100' });
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(100n);
    expect(await currentCheckout(db, actor)).toBeNull();
    await expect(cancelCheckout(db, actor, input.requestId)).rejects.toThrow('ORDER_FINAL');
    await finish(db, actor, first.id, 'refunded');
    expect(await stock()).toEqual({ available: 1, remaining: 1 });
  } finally {
    await client.end();
  }
});
it('超时释放与重复取消均只归还一次，旧请求不能复活', async () => {
  const { client, db, actor, tenant, input, stock } = await fixture();
  try {
    await openCheckout(db, actor, input);
    await client`update checkouts set expires_at=now()-interval '1 second' where tenant=${tenant}`;
    await expect(buy(db, actor, input)).rejects.toThrow('ORDER_FINAL');
    await Promise.all([expireCheckouts(db), expireCheckouts(db)]);
    expect(await stock()).toEqual({ available: 1, remaining: 1 });
    await expect(openCheckout(db, actor, input)).rejects.toThrow('ORDER_FINAL');
    const requestId = randomUUID();
    await openCheckout(db, actor, { ...input, requestId });
    await Promise.all([cancelCheckout(db, actor, requestId), cancelCheckout(db, actor, requestId)]);
    expect(await stock()).toEqual({ available: 1, remaining: 1 });
  } finally {
    await client.end();
  }
});
it('两位买家超时后同时交换商品与券，库存及券各占一份', async () => {
  const { client, db, actor, tenant, input, buyer } = await fixture();
  try {
    const other = { tenant, buyer: randomUUID() };
    const second = { sku: randomUUID(), requestId: randomUUID(), coupon: 'NEXT', expectedCents: '400' };
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${other.buyer},'swap@example.org','-')`;
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${second.sku},'另一商品',500,200,1)`;
    await client`update offers set available=2 where tenant=${tenant}`;
    await client`insert into coupons(tenant,code,cents,issued_by,expires_at,quota,remaining) values(${tenant},'NEXT',100,${buyer},now()+interval '1 hour',2,2)`;
    await client`update coupons set quota=2,remaining=2 where tenant=${tenant}`;
    await openCheckout(db, actor, input);
    await openCheckout(db, other, second);
    await client`update checkouts set expires_at=now()-interval '1 second' where tenant=${tenant}`;
    await Promise.all([
      openCheckout(db, actor, { ...second, requestId: randomUUID() }),
      openCheckout(db, other, { ...input, requestId: randomUUID() }),
    ]);
    expect(await client`select available from offers where tenant=${tenant}`).toEqual([
      { available: 1 },
      { available: 1 },
    ]);
    expect(await client`select remaining from coupons where tenant=${tenant}`).toEqual([
      { remaining: 1 },
      { remaining: 1 },
    ]);
  } finally {
    await client.end();
  }
});
it('末件争抢只预留给一位买家，付款与取消互斥', async () => {
  const { client, db, actor, tenant, input, stock } = await fixture();
  try {
    const other = { tenant, buyer: randomUUID() };
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${other.buyer},'peer@example.org','-')`;
    const attempts = await Promise.allSettled([
      openCheckout(db, actor, input),
      openCheckout(db, other, input),
    ]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = attempts[0].status === 'fulfilled' ? actor : other;
    await post(db, tenant, 'fund', 'cash', `wallet:${winner.buyer}`, 500n);
    const outcomes = await Promise.allSettled([
      buy(db, winner, input),
      cancelCheckout(db, winner, input.requestId),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const paid = outcomes[0].status === 'fulfilled';
    expect(await stock()).toEqual({ available: paid ? 0 : 1, remaining: paid ? 0 : 1 });
    expect(await balance(db, tenant, `wallet:${winner.buyer}`)).toBe(paid ? 100n : 500n);
  } finally {
    await client.end();
  }
});

it('渠道确认与原号重放同事务完成订单，额外渠道到账不再交付', async () => {
  const { client, db, tenant, buyer, sku, actor } = await fixture();
  try {
    const input = { sku, requestId: randomUUID(), expectedCents: '500' };
    await openCheckout(db, actor, input);
    const stripe = await preparePayment(db, actor, input.requestId, { provider: 'stripe', cents: '500' });
    const other = await preparePayment(db, actor, input.requestId, { provider: 'alipay', cents: '500' });
    const merchant = `acct_${randomUUID().replaceAll('-', '')}`;
    const [gateway] = gateways(
      JSON.stringify([
        {
          tenant,
          merchant,
          secretKey: 'sk_test_local',
          webhookSecret: 'whsec_mock',
          origin: 'https://store.invalid',
        },
      ])
    );
    await client`insert into stripe_merchants values(${tenant},${merchant})`;
    const [{ id }] =
      await client`insert into topups(tenant,buyer,request_id,cents,merchant,live) values(${tenant},${buyer},${stripe.requestId},500,${merchant},false) returning id`;
    const session = parseSession({
      id: `cs_${id}`,
      object: 'checkout.session',
      mode: 'payment',
      client_reference_id: id,
      livemode: false,
      currency: 'cny',
      amount_total: 500,
      metadata: { tenant, buyer, merchant, topup: id },
      status: 'complete',
      payment_status: 'paid',
      payment_intent: `pi_${id}`,
    });
    await Promise.all([confirm(db, gateway, session, id), confirm(db, gateway, session, id)]);
    const admin = { tenant, buyer: randomUUID(), role: 'admin' };
    await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${admin.buyer},'admin@example.org','admin','-')`;
    const remote = gateway.stripe;
    vi.spyOn(remote.accounts, 'retrieve').mockResolvedValue({ id: merchant } as Awaited<
      ReturnType<typeof remote.accounts.retrieve>
    >);
    const receipt: Awaited<ReturnType<typeof remote.refunds.create>> = {
      application: null,
      balance_transaction: null,
      charge: null,
      created: 1,
      customer: null,
      customer_account: null,
      payment_method: null,
      reason: null,
      receipt_number: null,
      source_transfer_reversal: null,
      transfer_reversal: null,
      lastResponse: { statusCode: 200, headers: {}, requestId: 'mock' },
      id: `re_${id}`,
      object: 'refund',
      status: 'succeeded',
      amount: 500,
      currency: 'cny',
      payment_intent: `pi_${id}`,
      metadata: { merchant, tenant, buyer, topup: id },
    };
    const create = vi.spyOn(remote.refunds, 'create').mockResolvedValue(receipt);
    vi.spyOn(remote.refunds, 'retrieve').mockResolvedValue(receipt);
    await expect(start(db, gateway, admin, id, '提前原退')).rejects.toBeInstanceOf(ReturnConflict);
    expect(create).not.toHaveBeenCalled();
    const [record] = (await history(db, actor, '', 1)).orders;
    expect(record).toMatchObject({ external: { provider: 'stripe', cents: '500' } });
    const orderId = String(record.id);
    await finish(db, actor, orderId, 'claimed');
    await submit(db, actor, {
      orderId,
      revision: 0,
      action: 'message',
      category: 'refund',
      body: '申请退款',
    });
    await saveRefundPolicy(db, admin, 'automatic', 0);
    await submit(db, admin, { orderId, revision: 1, action: 'close', decision: 'refund', body: '核实退回' });
    expect(await balance(db, tenant, `return_due:${buyer}`)).toBe(500n);
    await saveRefundPolicy(db, admin, 'manual', 1);
    const jobs = await claimAutomaticRefunds(db);
    expect(jobs).toContainEqual({ tenant, buyer: admin.buyer, provider: 'stripe', receipt: id });
    expect((await claimAutomaticRefunds(db)).some((r) => r.receipt === id)).toBe(false);
    expect(await start(db, gateway, admin, id, '原路退款')).toBe('succeeded');
    const proof = {
      originalPayment: `pi_${id}`,
      reference: `re_${id}`,
      currency: 'CNY' as const,
      amount: '5.00',
    };
    expect(await matchRefundProof(db, tenant, orderId, proof)).toBe(true);
    expect(await matchRefundProof(db, tenant, orderId, { ...proof, amount: '5.01' })).toBe(false);
    expect(await matchRefundProof(db, randomUUID(), orderId, proof)).toBe(false);
    expect(await acceptWalletRefund(db, actor, stripe.requestId)).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await refundQueue(db, actor)).toMatchObject([{ status: 'returned', orderId }]);
    expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
    await db.transaction((tx) =>
      receive(tx, 'alipay', { tenant, buyer, id: randomUUID(), request_id: other.requestId, cents: '500' })
    );
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
    expect(await balance(db, tenant, `return_due:${buyer}`)).toBe(500n);
    expect(await paymentIntent(db, actor, stripe.requestId)).toMatchObject({ state: 'applied', orderId });
    expect(await paymentIntent(db, actor, other.requestId)).toMatchObject({
      state: 'unallocated',
      orderId: null,
    });
    expect(await paymentIntent(db, { ...actor, buyer: randomUUID() }, stripe.requestId)).toBeNull();
    expect(await paymentIntent(db, { ...actor, tenant: randomUUID() }, stripe.requestId)).toBeNull();
    const center = await paymentResults(db, actor, 0, input.requestId);
    expect(center.items).toMatchObject([
      {
        state: 'paid',
        orderId,
        payments: expect.arrayContaining([
          expect.objectContaining({ state: 'unallocated', id: other.requestId }),
          expect.objectContaining({ state: 'applied', id: stripe.requestId }),
        ]),
      },
    ]);
    expect(await orderDetail(db, actor, orderId)).toMatchObject({
      id: orderId,
      state: 'revoked',
      service: { action: 'close' },
    });
    expect(await refundQueue(db, actor, input.requestId)).toHaveLength(2);
    expect(await refundQueue(db, actor, randomUUID())).toHaveLength(0);
    expect(await acceptWalletRefund(db, actor, other.requestId)).toBe(true);
    expect(await acceptWalletRefund(db, actor, other.requestId)).toBe(true);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(500n);
    expect(await client`select id from purchases where tenant=${tenant}`).toHaveLength(1);
    expect(
      (await client`select state from checkout_payments where tenant=${tenant} order by provider`).map(
        (r) => r.state
      )
    ).toEqual(['unallocated', 'applied']);
  } finally {
    await client.end();
  }
});
it('余额补差只按原单金额授权，已取消订单的晚到款保留独立记录', async () => {
  const { client, db, tenant, buyer, input, actor } = await fixture();
  try {
    await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 100n);
    await openCheckout(db, actor, input);
    await expect(
      preparePayment(db, actor, input.requestId, { provider: 'alipay', cents: '301' })
    ).rejects.toThrow('PRICE_CHANGED');
    const tender = { provider: 'epay' as const, method: 'wxpay' as const, cents: '300' };
    const attempt = await preparePayment(db, actor, input.requestId, tender);
    expect(await preparePayment(db, actor, input.requestId, { ...tender, cents: '400' })).not.toEqual(
      attempt
    );
    expect(await preparePayment(db, actor, input.requestId, tender)).toEqual(attempt);
    const extra = await preparePayment(db, actor, input.requestId, { provider: 'alipay', cents: '400' });
    await db.transaction((tx) =>
      receive(tx, 'epay', { tenant, buyer, id: randomUUID(), request_id: attempt.requestId, cents: '300' })
    );
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
    const [order] = await client`select id from purchases where tenant=${tenant}`;
    await finish(db, actor, order.id, 'refunded');
    const next = { ...input, requestId: randomUUID() };
    await openCheckout(db, actor, next);
    const late = await preparePayment(db, actor, next.requestId, {
      provider: 'usdt',
      method: 'TRC20',
      cents: '400',
    });
    await cancelCheckout(db, actor, next.requestId);
    for (const [provider, item] of [
      ['usdt', late],
      ['alipay', extra],
    ] as const)
      await db.transaction((tx) =>
        receive(tx, provider, { tenant, buyer, id: randomUUID(), request_id: item.requestId, cents: '400' })
      );
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(100n);
    expect(await balance(db, tenant, `return_due:${buyer}`)).toBe(1100n);
    expect(await refundQueue(db, actor)).toHaveLength(3);
    expect(await client`select id from purchases where tenant=${tenant}`).toHaveLength(1);
  } finally {
    await client.end();
  }
});

it('补差锁定钱包，另单不可抢占，重复发起不再冻结，到账仅结算一次', async () => {
  const { client, db, actor, tenant, buyer, input, stock } = await fixture();
  try {
    await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 100n);
    await openCheckout(db, actor, input);
    const tender = { provider: 'epay' as const, method: 'wxpay' as const, cents: '300' };
    const attempt = await preparePayment(db, actor, input.requestId, tender);
    await expect(post(db, tenant, 'spend', `wallet:${buyer}`, 'cash', 100n)).rejects.toThrow();
    expect(await balance(db, tenant, `held_wallet:${buyer}`)).toBe(100n);
    expect(await preparePayment(db, actor, input.requestId, tender)).toEqual(attempt);
    expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
    await db.transaction((tx) =>
      receive(tx, 'epay', { tenant, buyer, id: randomUUID(), request_id: attempt.requestId, cents: '300' })
    );
    expect(await currentCheckout(db, actor)).toBeNull();
    expect(await stock()).toEqual({ available: 0, remaining: 0 });
    await expect(preparePayment(db, actor, input.requestId, tender)).rejects.toThrow('ORDER_FINAL');
    expect(await client`select id from purchases where tenant=${tenant}`).toHaveLength(1);
    expect(await balance(db, tenant, `held_wallet:${buyer}`)).toBe(0n);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
  } finally {
    await client.end();
  }
});
it('补差和消费金并发取消只释放一次，保留完整的对账凭证', async () => {
  const { client, db, actor, tenant, buyer, input } = await fixture();
  try {
    await post(db, tenant, 'cashfund', 'cash', `wallet:${buyer}`, 100n);
    await post(db, tenant, 'award', 'promo_expense', `promo:${buyer}`, 50n);
    await openCheckout(db, actor, { ...input, promoCents: '50' });
    await Promise.all(
      [0, 1].map(() => preparePayment(db, actor, input.requestId, { provider: 'alipay', cents: '250' }))
    );
    expect(await currentCheckout(db, actor)).toMatchObject({ walletHeld: '100', promoCents: '50' });
    expect(await balance(db, tenant, `promo:${buyer}`)).toBe(0n);
    await Promise.all([0, 1].map(() => cancelCheckout(db, actor, input.requestId)));
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(100n);
    expect(await balance(db, tenant, `promo:${buyer}`)).toBe(50n);
    expect(await balance(db, tenant, `held_promo:${buyer}`)).toBe(0n);
    expect(await balance(db, tenant, `held_wallet:${buyer}`)).toBe(0n);
  } finally {
    await client.end();
  }
});
it('即时交付要求买家确认，预留后商家变更不影响已确认策略', async () => {
  const { client, db, actor, tenant, buyer, input } = await fixture();
  try {
    await client`update offers set instant=true where tenant=${tenant}`;
    await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 500n);
    await expect(buy(db, actor, input)).rejects.toThrow('STALE');
    await expect(openCheckout(db, actor, input)).rejects.toThrow('STALE');
    const agreed = { ...input, instant: true };
    await openCheckout(db, actor, agreed);
    await client`update offers set instant=false where tenant=${tenant}`;
    const result = await buy(db, actor, agreed);
    expect(result.state).toBe('claimed');
    expect(await buy(db, actor, agreed)).toEqual(result);
    await expect(buy(db, actor, input)).rejects.toThrow('REQUEST_CHANGED');
    expect(await balance(db, tenant, 'sales')).toBe(400n);
  } finally {
    await client.end();
  }
});

it('预检按券后价提示审核，重复试算不消耗券或库存', async () => {
  const { client, db, actor, sku, stock } = await fixture();
  try {
    expect(
      await configureLimit(db, actor, { version: 0, minutes: 60, capacity: 0, reviewCents: '500' })
    ).toBe(true);
    expect((await preflight(db, actor, sku)).review).toBe(true);
    for (let i = 0; i < 2; i++) expect((await preflight(db, actor, sku, 'SAVE')).review).toBe(false);
    expect(await stock()).toMatchObject({ available: 1, remaining: 1 });
  } finally {
    await client.end();
  }
});

it.each([
  '备用代收',
  '双击重试交付',
  '重试交付与退款',
  '自动供货',
  '取消预留',
  '过期预留',
  '余额竞争',
  '停用直收',
])('分店直收 %s，父子库存和钱包一致', async (mode) => {
  const { client, db, actor, tenant, buyer, sku } = await fixture();
  const parent = randomUUID(),
    agent = randomUUID(),
    source = randomUUID();
  const owner = { tenant: parent, buyer: agent, role: 'agent' as const };
  try {
    await client`insert into tenants(tenant,slug) values(${parent},${parent})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${parent},${agent},'supplier@example.org','-','agent')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${buyer})`;
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${parent},${source},'供货',200,100,2)`;
    await client`update offers set instant=true where tenant=${tenant}`;

    const race = mode === '余额竞争';
    if (race) {
      await client`update offers set available=2,price=9000,cost=7000 where tenant=${tenant}`;
      await client`update offers set price=7000 where tenant=${parent}`;
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${parent},${agent},200,0,1,true)`;
    }
    await authorizeSupply(db, owner, {
      branch: tenant,
      sku,
      source,
      cents: race ? '7000' : '200',
      units: race ? 2 : 1,
    });
    const input = { sku, requestId: randomUUID(), expectedCents: race ? '9000' : '500', instant: true };
    await expect(openCheckout(db, actor, input)).rejects.toThrow();
    expect(await currentCheckout(db, actor)).toBeNull();
    if (mode === '备用代收') {
      await client`insert into branch_policy(tenant,actor,rules,revision) values(${parent},${agent},'{"saas_allow_own_payment_global":false}',1)`;
      await client`insert into collection_rules(tenant,branch,actor,merchant,revision,standby) values(${parent},${tenant},${agent},'branch-resale',1,true)`;
      await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${parent},${agent},50,0,1,true)`;
      const cmd = { ...input, collector: parent, acceptStandby: true as const };
      await openCheckout(db, actor, cmd);
      await cancelCheckout(db, actor, input.requestId);
      const other = { ...cmd, requestId: randomUUID() };
      await openCheckout(db, actor, other);
      const { requestId } = await preparePayment(db, actor, other.requestId, {
        provider: 'alipay',
        cents: '500',
      });
      const id = randomUUID();
      await client`insert into alipay_topups(id,tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,trade_no,paid_at)
 values(${id},${tenant},${buyer},${requestId},'branch-resale','2026888838000004','2088888838000001',500,'paid',${id},now())`;
      await db.transaction((tx) =>
        receive(tx, 'alipay', { id, tenant, buyer, request_id: requestId, cents: '500' })
      );
      expect(await balance(db, parent, `wallet:${agent}`)).toBe(0n);
      expect(await balance(db, parent, `due_to:${tenant}`)).toBe(250n);
      expect(await balance(db, tenant, `due_from:${parent}`)).toBe(-250n);
      const issuer = randomUUID();
      await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${parent},${issuer},'admin@example.org','-','admin')`;
      const [sourceOrder] = await client`select id from purchases where tenant=${parent} and state='claimed'`;
      for (let i = 0; i < 2; i++)
        await reverse(db, { tenant: parent, buyer: issuer }, sourceOrder.id, '代销采购退回');
      expect(await balance(db, parent, `wallet:${agent}`)).toBe(0n);
      expect(await balance(db, parent, `due_to:${tenant}`)).toBe(450n);
      expect(await balance(db, tenant, `due_from:${parent}`)).toBe(-450n);
      expect(await inspect(db, parent)).toMatchObject({ count: 0 });
      expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
      return;
    }
    await post(db, parent, 'fund', 'cash', `wallet:${agent}`, race ? 7200n : 500n);
    const target = new URL(process.env.ACCT_TEST_URL ?? '');
    target.username = 'accthub_runtime';
    target.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
    const runtime = postgres(target.href, { max: 2 });
    try {
      const scoped = tenantDatabase(drizzle(runtime));
      if (mode === '停用直收') {
        await client`insert into branch_policy(tenant,actor,rules,revision) values(${parent},${agent},'{"saas_allow_own_payment_global":false}',1)`;
        await expect(withTenant(tenant, () => openCheckout(scoped, actor, input))).rejects.toThrow('STALE');
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(500n);
        expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
          { available: 2 },
        ]);
        return;
      }
      if (race) {
        const second = randomUUID();
        await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${second},'second@example.org','-')`;
        const outcomes = await Promise.allSettled(
          [buyer, second].map((id) =>
            withTenant(tenant, () =>
              openCheckout(scoped, { tenant, buyer: id }, { ...input, requestId: randomUUID() })
            )
          )
        );
        expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
        expect(await balance(db, parent, `fee_pending:${agent}`)).toBe(200n);
        expect(await operatingFunds(platformDatabase(drizzle(runtime)), owner)).toMatchObject({
          available: '0',
          procurement: '7000',
          fees: '200',
          shops: [{ branch: tenant, procurement: '7000', fees: '200' }],
        });
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(0n);
        expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
          { available: 1 },
        ]);
        const held =
          await client`select buyer,request_id from checkouts where tenant=${tenant} and state='pending'`;
        expect(held).toHaveLength(1);
        await withTenant(tenant, () =>
          cancelCheckout(scoped, { tenant, buyer: held[0].buyer }, held[0].request_id)
        );
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(7200n);
        expect(await balance(db, parent, `fee_pending:${agent}`)).toBe(0n);
        expect(await operatingFunds(platformDatabase(drizzle(runtime)), owner)).toMatchObject({
          available: '7200',
          procurement: '0',
          fees: '0',
        });
        return;
      }
      await withTenant(tenant, () => openCheckout(scoped, actor, input));
      await withTenant(tenant, () => openCheckout(scoped, actor, input));
      expect(await balance(db, parent, `wallet:${agent}`)).toBe(300n);
      expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
        { available: 1 },
      ]);
      if (mode === '取消预留' || mode === '过期预留') {
        if (mode === '取消预留')
          await Promise.all([
            withTenant(tenant, () => cancelCheckout(scoped, actor, input.requestId)),
            withTenant(tenant, () => cancelCheckout(scoped, actor, input.requestId)),
          ]);
        else {
          await client`update checkouts set expires_at=now()-interval '1 second' where tenant=${tenant}`;
          await expireCheckouts(db);
        }
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(500n);
        expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
          { available: 2 },
        ]);
        return;
      }
      if (mode !== '自动供货') await client`update accounts set suspended=true where tenant=${parent}`;
      await openCheckout(db, actor, input);
      const payment = await preparePayment(db, actor, input.requestId, {
        provider: 'alipay',
        cents: '500',
      });
      await platformDatabase(drizzle(runtime)).transaction((tx) =>
        receive(tx, 'alipay', {
          tenant,
          buyer,
          id: randomUUID(),
          request_id: payment.requestId,
          cents: '500',
        })
      );
    } finally {
      await runtime.end();
    }
    const [order] = await client`select id,state from purchases where tenant=${tenant}`;
    if (mode === '自动供货') {
      expect(order?.state).toBe('claimed');
      expect(await balance(db, parent, `wallet:${agent}`)).toBe(300n);
      return;
    }
    expect(order?.state).toBe('reserved');
    await expect(finish(db, actor, order.id, 'claimed')).rejects.toThrow('REVIEW_REQUIRED');
    await expect(deliverSupply(db, order.id, actor)).rejects.toThrow('FORBIDDEN');
    await client`update accounts set suspended=false where tenant=${parent}`;
    if (mode === '重试交付与退款') {
      const race = await Promise.allSettled([
        deliverSupply(db, order.id, owner),
        finish(db, actor, order.id, 'refunded'),
      ]);
      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const delivered = race[0].status === 'fulfilled';
      expect(await balance(db, parent, `wallet:${agent}`)).toBe(delivered ? 300n : 500n);
      expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
        { available: delivered ? 1 : 2 },
      ]);
      expect(await client`select state from purchases where tenant=${tenant}`).toMatchObject([
        { state: delivered ? 'claimed' : 'refunded' },
      ]);
      return;
    }
    const result = await Promise.all([
      deliverSupply(db, order.id, owner),
      deliverSupply(db, order.id, owner),
    ]);
    expect(result.map((r) => r.status)).toEqual(['delivered', 'delivered']);
    expect(await balance(db, parent, `wallet:${agent}`)).toBe(300n);
    expect(await client`select state from purchases where tenant=${parent}`).toMatchObject([
      { state: 'claimed' },
    ]);
    expect(await client`select available from offers where tenant=${parent}`).toMatchObject([
      { available: 1 },
    ]);
    await expect(finish(db, actor, order.id, 'refunded')).rejects.toThrow('ORDER_FINAL');
  } finally {
    await client.end();
  }
});

it('服务费优先级与实付快照覆盖预留、重复取消、交付和跨期冲正', async () => {
  const { db, client, tenant, sku, actor, buyer } = await fixture();
  const parent = randomUUID(),
    agent = randomUUID(),
    admin = { tenant: parent, buyer: randomUUID(), role: 'admin' as const };
  try {
    await client`insert into tenants(tenant,slug) values(${parent},${parent})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${parent},${agent},'agent@example.test','-','agent'),(${parent},${admin.buyer},'admin@example.test','-','admin')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${buyer})`;
    await client`update offers set price=8500 where tenant=${tenant}`;
    const wallet = `wallet:${agent}`;
    await post(db, parent, 'initial', 'cash', wallet, 1000n);
    await post(db, tenant, 'initial', 'cash', `wallet:${buyer}`, 8500n);
    const defaults = {
      branch: null,
      plan: null,
      sku: null,
      bps: 0,
      fixed: '1',
      cap: null,
      enabled: true,
      revision: 0,
    };
    const sale = () => ({ sku, requestId: randomUUID(), expectedCents: '8500' });
    const verifyFee = async (value: bigint) => {
      const input = sale();
      await openCheckout(db, actor, input);
      expect(await balance(db, parent, wallet)).toBe(1000n - value);
      await cancelCheckout(db, actor, input.requestId);
      await cancelCheckout(db, actor, input.requestId);
      expect(await balance(db, parent, wallet)).toBe(1000n);
    };
    await verifyFee(0n);
    await saveFee(db, db, admin, defaults);
    await expect(saveFee(db, db, admin, defaults)).rejects.toThrow('STALE');
    await verifyFee(1n);
    await assignPlan(db, admin, { branch: tenant, plan: '基础' });
    await saveFee(db, db, admin, {
      ...defaults,
      plan: '基础',
      fixed: '100',
      cap: '50',
      staffLimit: 0,
      productLimit: 1,
      allowUpstream: false,
    });
    await client`insert into listing_policies(tenant,branch,mode,actor,version) values(${parent},${tenant},'auto',${admin.buyer},1)`;
    await client`insert into upstream_permissions(tenant,branch,actor,enabled,revision) values(${parent},${tenant},${admin.buyer},true,1)`;
    expect(await client`select tenant from upstream_blocked where tenant=${tenant}`).toHaveLength(1);
    await expect(
      client`insert into offers(tenant,sku,title,price,cost,available,published) values(${tenant},${randomUUID()},'第二件',500,100,1,true)`
    ).rejects.toMatchObject({ constraint_name: 'plan_limit' });
    const operator = randomUUID();
    await client`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${operator},'staff@example.org','-')`;
    await expect(
      client`insert into staff_assignments(tenant,buyer,issuer,duty) values(${tenant},${operator},${buyer},'audit')`
    ).rejects.toMatchObject({ constraint_name: 'plan_limit' });
    await verifyFee(50n);
    await saveFee(db, db, admin, { ...defaults, branch: tenant, fixed: '20', bps: 100 });
    await verifyFee(105n);
    const rule = { ...defaults, branch: tenant, sku, bps: 300, fixed: '0' };
    await saveFee(db, db, admin, rule);
    await client`update offers set price=10000,cost=8246 where tenant=${tenant}`;
    await client`update coupons set cents=1000 where tenant=${tenant}`;
    await post(db, tenant, 'award', 'promo_expense', `promo:${buyer}`, 500n);
    const input = { ...sale(), coupon: 'SAVE', promoCents: '500', expectedCents: '9000' };
    // 实付 85 元扣除 2.55 元服务费，成本 82.46 元时拒绝，保本时放行。
    await expect(openCheckout(db, actor, input)).rejects.toMatchObject({
      cause: { constraint_name: 'negative_margin' },
    });
    await expect(buy(db, actor, input)).rejects.toMatchObject({
      cause: { constraint_name: 'negative_margin' },
    });
    expect(await balance(db, parent, wallet)).toBe(1000n);
    expect(await currentCheckout(db, actor)).toBeNull();
    await client`update offers set cost=8245 where tenant=${tenant}`;
    await openCheckout(db, actor, input);
    expect(await balance(db, parent, wallet)).toBe(745n);
    await saveFee(db, db, admin, { ...rule, revision: 1, bps: 500 });
    const order = await buy(db, actor, input);
    expect(await balance(db, parent, `fee_pending:${agent}`)).toBe(255n);
    await finish(db, actor, order.id, 'claimed');
    expect(await balance(db, parent, 'fee_income')).toBe(255n);
    const issuer = randomUUID();
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${issuer},'owner@example.test','-','admin')`;
    await reverse(db, { tenant, buyer: issuer }, order.id, '退款');
    expect(await balance(db, parent, wallet)).toBe(1000n);
    expect(await balance(db, parent, 'fee_income')).toBe(0n);
    expect(await inspect(db, parent)).toMatchObject({ count: 0 });
  } finally {
    await client.end();
  }
});

it.each([
  { standby: false, provider: 'alipay' },
  { standby: true, provider: 'alipay' },
  { standby: false, provider: 'epay' },
  { standby: true, provider: 'epay' },
] as const)(
  '代收按成交商户锁定，切回本店不影响既有交易，余额不足时切换 %s',
  async ({ standby, provider }) => {
    const { db, client, tenant, buyer, actor, input } = await fixture();
    const parent = randomUUID(),
      agent = randomUUID(),
      admin = { tenant: parent, buyer: randomUUID(), role: 'admin' as const };
    const channel = {
      provider,
      merchant: standby ? 'contracted-b' : 'contracted-a',
      tenant,
      platform: parent,
      active: true,
    };
    const rule = { standby, branch: tenant, sku: null, merchant: channel.merchant, revision: 0 };
    const url = new URL(process.env.ACCT_TEST_URL ?? '');
    url.username = 'accthub_runtime';
    url.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
    const runtime = postgres(url.href, { max: 2 });
    const scoped = tenantDatabase(drizzle(runtime)),
      platform = platformDatabase(drizzle(runtime));
    try {
      await client`insert into tenants(tenant,slug) values(${parent},${parent})`;
      await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${parent},${agent},'agent@example.test','-','agent'),(${parent},${admin.buyer},'admin@example.test','-','admin')`;
      await client`insert into branches(parent,agent,branch,administrator) values(${parent},${agent},${tenant},${buyer})`;
      await withTenant(parent, async () => {
        await expect(setCollector(scoped, platform, admin, rule, [])).rejects.toThrow('INVALID');
        await setCollector(scoped, platform, admin, rule, [channel]);
        await expect(setCollector(scoped, platform, admin, rule, [channel])).rejects.toThrow('STALE');
        expect(await collectionSettings(scoped, platform, admin, [channel])).toMatchObject({
          shops: [{ branch: tenant, merchant: channel.merchant }],
        });
      });
      if (standby) {
        await withTenant(tenant, async () => {
          await expect(openCheckout(scoped, actor, { ...input, collector: parent })).rejects.toThrow();
        });
        await client`insert into shop_fee_rules(tenant,actor,fixed,bps,revision,enabled) values(${parent},${admin.buyer},0,300,1,true)`;
        await withTenant(tenant, async () => {
          await expect(openCheckout(scoped, actor, { ...input, collector: parent })).rejects.toThrow();
          const cancel = {
            ...input,
            requestId: randomUUID(),
            collector: parent,
            acceptStandby: true as const,
          };
          await openCheckout(scoped, actor, cancel);
          await cancelCheckout(scoped, actor, cancel.requestId);
        });
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(0n);
      }
      const payment = await withTenant(tenant, async () => {
        await expect(openCheckout(scoped, actor, input)).rejects.toThrow();
        expect(await currentCheckout(scoped, actor)).toBeNull();
        const held = await openCheckout(scoped, actor, {
          ...input,
          collector: parent,
          acceptStandby: standby ? true : undefined,
        });
        expect(held?.collector).toBe(parent);
        await expect(buy(scoped, actor, input)).rejects.toThrow('INVALID');
        await expect(
          preparePayment(scoped, actor, input.requestId, { provider: 'stripe', cents: '400' })
        ).rejects.toThrow('INVALID');
        return preparePayment(scoped, actor, input.requestId, {
          provider,
          method: provider === 'epay' ? 'wxpay' : undefined,
          cents: '400',
        });
      });
      await withTenant(parent, () =>
        setCollector(scoped, platform, admin, { ...rule, standby: false, merchant: null, revision: 1 }, [
          channel,
        ])
      );
      expect(await paymentCollector(db, actor, payment.requestId, provider)).toMatchObject({
        collector: parent,
        merchant: channel.merchant,
      });
      const topup = randomUUID();
      if (provider === 'epay')
        await client`insert into epay_topups(id,tenant,buyer,request_id,merchant,origin,pid,channel,cents,state,trade_no,paid_at)
values(${topup},${tenant},${buyer},${payment.requestId},${channel.merchant},'https://epay.example',${standby ? '1234' : '1235'},'wxpay',400,'paid',${topup},clock_timestamp())`;
      else
        await client`insert into alipay_topups(id,tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,trade_no,paid_at)
 values(${topup},${tenant},${buyer},${payment.requestId},${channel.merchant},${standby ? '2026888838000002' : '2026888838000001'},'2088888838000001',400,'paid',${topup},clock_timestamp())`;
      await platform.transaction((tx) =>
        receive(tx, provider, { tenant, buyer, id: topup, request_id: payment.requestId, cents: '400' })
      );
      expect(await balance(db, parent, `due_to:${tenant}`)).toBe(400n);
      expect(await balance(db, tenant, `due_from:${parent}`)).toBe(-400n);
      if (standby) {
        const [sale] = await client`select id from purchases where tenant=${tenant}`;
        await finish(db, actor, sale.id, 'claimed');
        expect(await balance(db, parent, `wallet:${agent}`)).toBe(0n);
        expect(await balance(db, parent, `due_to:${tenant}`)).toBe(388n);
        expect(await balance(db, tenant, `due_from:${parent}`)).toBe(-388n);
        expect(await balance(db, parent, 'fee_income')).toBe(12n);
      }
      expect(
        await client`select state from checkout_payments where request_id=${payment.requestId}`
      ).toMatchObject([{ state: 'applied' }]);
      expect(await inspect(db, parent)).toMatchObject({ count: 0 });
      expect(await inspect(db, tenant)).toMatchObject({ count: 0 });
    } finally {
      await runtime.end();
      await client.end();
    }
  }
);

it('渠道费用按分向上取整，保本边界放行且重放保留费率快照', async () => {
  const { client, db, actor, input, tenant } = await fixture();
  try {
    await openCheckout(db, actor, input);
    const payment = { provider: 'alipay' as const, cents: '400' };
    vi.stubEnv('CHECKOUT_FEE_BPS_ALIPAY', '5001');
    await expect(preparePayment(db, actor, input.requestId, payment)).rejects.toThrow('PRICE_CHANGED');
    vi.stubEnv('CHECKOUT_FEE_BPS_ALIPAY', '5000');
    const held = await preparePayment(db, actor, input.requestId, payment);
    vi.stubEnv('CHECKOUT_FEE_BPS_ALIPAY', '10000');
    expect(await preparePayment(db, actor, input.requestId, payment)).toMatchObject({
      requestId: held.requestId,
    });
    expect(
      await client`select estimated_fee::text as fee from checkout_payments where tenant=${tenant}`
    ).toEqual([{ fee: '200' }]);
  } finally {
    vi.unstubAllEnvs();
    await client.end();
  }
});

it('购物车合并扣款原子回滚，乱序并发重放和单项退款', async () => {
  const { db, client, tenant, actor, buyer, sku } = await fixture();
  try {
    const other = randomUUID();
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${other},'商品二',300,100,1)`;
    const items = [
      { sku, requestId: randomUUID(), instant: false, expectedCents: '500' },
      { sku: other, requestId: randomUUID(), instant: false, expectedCents: '300' },
    ];
    const cmd = { id: randomUUID(), items };
    const wallet = `wallet:${buyer}`;
    await post(db, tenant, 'initial', 'cash', wallet, 799n);
    await expect(checkoutCart(db, actor, cmd)).rejects.toThrow();
    expect(await balance(db, tenant, wallet)).toBe(799n);
    expect(await client`select id from purchases where tenant=${tenant}`).toHaveLength(0);
    await post(db, tenant, 'extra', 'cash', wallet, 1n);
    const [a, b] = await Promise.all([
      checkoutCart(db, actor, cmd),
      checkoutCart(db, actor, { ...cmd, items: [...items].reverse() }),
    ]);
    expect(a).toEqual(b);
    expect(a.total).toBe('800');
    expect(await balance(db, tenant, wallet)).toBe(0n);
    await expect(checkoutCart(db, actor, { ...cmd, id: randomUUID() })).rejects.toThrow('REQUEST_CHANGED');
    await finish(db, actor, a.orders[0], 'refunded');
    expect(await checkoutCart(db, actor, cmd)).toEqual(a);
    expect(await balance(db, tenant, wallet)).toBe(sku.localeCompare(other) < 0 ? 500n : 300n);
  } finally {
    await client.end();
  }
});
