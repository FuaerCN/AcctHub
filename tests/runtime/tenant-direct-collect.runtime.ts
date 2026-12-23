import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  orders,
  paymentIntents,
  productCards,
  products,
  upstreamOrders,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { deductAgentDirectCollectFloorAtomic } from '../../worker/domains/payment/tenant-payment.service';
import { finalizeOrderDeliveryWithCards } from '../../worker/domains/upstream/upstream.fulfillment.service';
import type { Env } from '../../worker/env';
import { createDb } from '../../worker/infra/db';
import { D1_TEST_SETUP_SECRET, type D1Harness, startD1Harness } from './runtime-harness';

describe('workerd D1 分站直收 tenant_direct_collect 并发与闭环门禁', () => {
  let runtime: D1Harness | undefined;

  beforeEach(async () => {
    runtime = await startD1Harness();
  });

  afterEach(async () => {
    await runtime?.harness.close();
    runtime = undefined;
  });

  function getRuntime() {
    if (!runtime) throw new Error('D1 测试运行时未启动');
    return runtime;
  }

  function directEnv(): Env {
    return {
      DB: getRuntime().d1,
      APP_ENV: 'test',
      SANDBOX_MODE: 'false',
      JWT_SECRET: 'only-for-local-d1-gate-tests-0000000',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'd1test',
        keys: { d1test: Buffer.from('accthub-d1-gate-enc-key-32bytes!').toString('base64') },
      }),
      DATA_FINGERPRINT_KEY: Buffer.from('accthub-d1-gate-fp-key-32-bytes!').toString('base64'),
    };
  }

  async function setupHierarchyFixture(opts?: { sellerBalance?: number; parentBalance?: number }) {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'dc', name: '直收组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'dc-cat', name: '直收类' })
      .returning();

    const [parentTier] = await db
      .insert(agentTiers)
      .values({ code: 'parent-vip', name: '总代', levelRank: 3, discountRate: 0.6 })
      .returning();
    const [childTier] = await db
      .insert(agentTiers)
      .values({
        code: 'child-vip',
        name: '子站',
        levelRank: 2,
        discountRate: 0.8,
        allowOwnPayment: 1,
      })
      .returning();

    const [parentUser] = await db
      .insert(users)
      .values({
        email: 'parent-dc@example.test',
        displayName: '总代老板',
        passwordHash: 'x',
        balance: opts?.parentBalance ?? 0,
      })
      .returning();
    const [parentAgent] = await db
      .insert(agents)
      .values({
        userId: parentUser.id,
        slug: 'dc-parent',
        brandName: '总代站',
        tierId: parentTier.id,
        apiKey: 'dc-parent-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    // 通过注册接口拿子分站站长的有效登录 JWT，方便直接调用 /api/agent/* 接口
    const reg = await getRuntime().worker.fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'child-dc@example.test',
        password: 'ChildDcPassword123!',
        display_name: '子站长',
      }),
    });
    const regBody = (await reg.json()) as { token: string; user: { id: number } };
    expect(reg.status).toBe(200);
    const childUserId = regBody.user.id;
    await db
      .update(users)
      .set({ balance: opts?.sellerBalance ?? 200, siteAgentId: parentAgent.id })
      .where(eq(users.id, childUserId));

    const [childAgent] = await db
      .insert(agents)
      .values({
        userId: childUserId,
        slug: 'dc-child',
        brandName: '子分站',
        tierId: childTier.id,
        parentAgentId: parentAgent.id,
        ancestorPath: `/${parentAgent.id}/`,
        apiKey: 'dc-child-key',
        status: 'active',
      })
      .returning();

    const [prod] = await db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'dc-plat-prod',
        title: '平台代销直收商品',
        basePrice: 100,
        stockMode: 'cards',
        allowCardSelection: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
      })
      .returning();

    return {
      db,
      cat,
      prod,
      parentUser,
      parentAgent,
      childUserId,
      childToken: regBody.token,
      childAgent,
    };
  }

  it('D1-DIRECT-COLLECT-OOS 分站直收并发抢同一预选卡密：扣底价后缺货必原子退底价、上级仅收1次极差', async () => {
    const f = await setupHierarchyFixture({ sellerBalance: 200, parentBalance: 0 });
    const [card] = await f.db
      .insert(productCards)
      .values({
        ownerAgentId: 0,
        productId: f.prod.id,
        specId: 'std',
        cardContent: 'DC-ONLY-CARD-001',
        publicLabel: '黄金1号',
        status: 'available',
      })
      .returning();

    const [buyer1] = await f.db
      .insert(users)
      .values({ email: 'dcb1@example.test', displayName: '直收买家1', passwordHash: 'x', balance: 0 })
      .returning();
    const [buyer2] = await f.db
      .insert(users)
      .values({ email: 'dcb2@example.test', displayName: '直收买家2', passwordHash: 'x', balance: 0 })
      .returning();

    const snap = JSON.stringify({
      fulfillment: {
        specId: 'std',
        stockMode: 'cards',
        deliveryType: 'auto',
        upstreamOnly: false,
        mainUnitPrice: 100,
        selectedCardId: card.id,
      },
    });
    const o1 = 'AH-DC-OOS-1';
    const o2 = 'AH-DC-OOS-2';
    for (const orderRow of [
      {
        orderNo: o1,
        userId: buyer1.id,
        agentId: f.childAgent.id,
        tenantSlug: f.childAgent.slug,
        contactEmail: buyer1.email,
        productId: f.prod.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: f.prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        status: 'pending_payment',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-DC-1',
      },
      {
        orderNo: o2,
        userId: buyer2.id,
        agentId: f.childAgent.id,
        tenantSlug: f.childAgent.slug,
        contactEmail: buyer2.email,
        productId: f.prod.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: f.prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        status: 'pending_payment',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-DC-2',
      },
    ]) {
      await f.db.insert(orders).values(orderRow);
    }
    await f.db.insert(paymentIntents).values([
      {
        intentNo: 'PAY-DC-1',
        bizType: 'order',
        bizRef: o1,
        userId: buyer1.id,
        siteAgentId: f.childAgent.id,
        paymentOwnerAgentId: f.childAgent.id,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        currency: 'CNY',
        amountCny: 100,
        payAmount: 100,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
      {
        intentNo: 'PAY-DC-2',
        bizType: 'order',
        bizRef: o2,
        userId: buyer2.id,
        siteAgentId: f.childAgent.id,
        paymentOwnerAgentId: f.childAgent.id,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        currency: 'CNY',
        amountCny: 100,
        payAmount: 100,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
    ]);

    const fire = async (intentNo: string, tradeNo: string) => {
      const r = await getRuntime().worker.fetch('/__test/complete-payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intentNo,
          originUrl: 'https://dc-child.localhost',
          receipt: { provider: 'epay', currency: 'CNY', tradeNo, amountMinor: 10000 },
        }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { ok: boolean };
    };

    const [res1, res2] = await Promise.all([fire('PAY-DC-1', 'DC-TR-1'), fire('PAY-DC-2', 'DC-TR-2')]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);

    const ord1 = (await f.db.select().from(orders).where(eq(orders.orderNo, o1)))[0];
    const ord2 = (await f.db.select().from(orders).where(eq(orders.orderNo, o2)))[0];
    expect([ord1.status, ord2.status].sort()).toEqual(['delivered', 'fulfillment_failed']);

    // 直收缺货单严禁向买家铸造无备付金支撑的平台钱包余额
    const [b1After] = await f.db.select().from(users).where(eq(users.id, buyer1.id));
    const [b2After] = await f.db.select().from(users).where(eq(users.id, buyer2.id));
    expect(b1After.balance).toBe(0);
    expect(b2After.balance).toBe(0);

    // 站长净扣除仅 1 笔拿货底价 ¥80（初始 ¥200 -> 最终 ¥120）
    const [sellerAfter] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    expect(sellerAfter.balance).toBe(120);

    // 上级仅收到 1 笔极差利润 ¥20（0.8 - 0.6 = 0.2 * 100 = 20）
    const [parentAfter] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    expect(parentAfter.balance).toBe(20);
    const ledgers = await f.db.select().from(commissionLedger);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0].amount).toBe(20);
  });

  it('D1-DIRECT-COLLECT-UPSTREAM-ASYNC 分站直收走上游异步出卡：无上级绝不按retail派润，有上级仅按b2b_api派1次极差', async () => {
    const f = await setupHierarchyFixture({ sellerBalance: 300, parentBalance: 0 });
    const env = directEnv();

    // 构造一个无上级的直收站长
    const [soloUser] = await f.db
      .insert(users)
      .values({ email: 'solo-dc@example.test', displayName: '独立站长', passwordHash: 'x', balance: 200 })
      .returning();
    const [soloAgent] = await f.db
      .insert(agents)
      .values({
        userId: soloUser.id,
        slug: 'dc-solo',
        brandName: '独立直收站',
        tierId: f.childAgent.tierId,
        parentAgentId: null,
        ancestorPath: '/',
        apiKey: 'dc-solo-key',
        status: 'active',
      })
      .returning();

    const [upSrc] = await f.db
      .insert(upstreamSources)
      .values({ name: '直收上游测试源', baseUrl: 'https://up.example.test' })
      .returning();

    // 场景一：无上级直收订单走上游异步出卡
    const soloOrderNo = 'AH-DC-UP-SOLO';
    await f.db.insert(orders).values({
      orderNo: soloOrderNo,
      userId: soloUser.id,
      agentId: soloAgent.id,
      tenantSlug: soloAgent.slug,
      contactEmail: 'b1@example.test',
      productId: f.prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: f.prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      commissionAmount: 0,
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: upSrc.id,
      upstreamStatus: 'pending',
      paymentMethod: 'epay',
    });
    const soloFloor = await deductAgentDirectCollectFloorAtomic(env, f.db, {
      orderNo: soloOrderNo,
      sellingAgentId: soloAgent.id,
      baseMainTotal: 100,
      totalAmount: 100,
    });
    expect(soloFloor.funded).toBe(true);
    expect(soloFloor.floorAmount).toBe(80);
    const [upSolo] = await f.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: soloOrderNo,
        idempotencyOutTradeNo: `${soloOrderNo}-A1`,
        sourceId: upSrc.id,
        sourceName: upSrc.name,
        productId: f.prod.id,
        specId: 'std',
        quantity: 1,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const finSolo = await finalizeOrderDeliveryWithCards(env, {
      localOrderNo: soloOrderNo,
      cards: ['UP-SOLO-CARD-1'],
      upstreamSourceId: upSrc.id,
      upstreamOrderNo: 'SUP-SOLO-1',
      upstreamCostTotal: 50,
      upstreamOrderRowId: upSolo.id,
    });
    expect(finSolo.ok).toBe(true);

    // 关键断言：独立直收站长不得因为无上级而被按 retail 再次发放利润（余额保持 200 - 80 = 120）
    const [soloUserAfter] = await f.db.select().from(users).where(eq(users.id, soloUser.id));
    expect(soloUserAfter.balance).toBe(120);
    const [soloOrdAfter] = await f.db.select().from(orders).where(eq(orders.orderNo, soloOrderNo));
    expect(soloOrdAfter.status).toBe('delivered');
    expect(soloOrdAfter.commissionAmount).toBe(0);

    // 场景二：有上级直收订单走上游异步出卡
    const childOrderNo = 'AH-DC-UP-CHILD';
    await f.db.insert(orders).values({
      orderNo: childOrderNo,
      userId: f.childUserId,
      agentId: f.childAgent.id,
      tenantSlug: f.childAgent.slug,
      contactEmail: 'b2@example.test',
      productId: f.prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: f.prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      commissionAmount: 0,
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: upSrc.id,
      upstreamStatus: 'pending',
      paymentMethod: 'epay',
    });
    const childFloor = await deductAgentDirectCollectFloorAtomic(env, f.db, {
      orderNo: childOrderNo,
      sellingAgentId: f.childAgent.id,
      baseMainTotal: 100,
      totalAmount: 100,
    });
    expect(childFloor.funded).toBe(true);
    const [upChild] = await f.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: childOrderNo,
        idempotencyOutTradeNo: `${childOrderNo}-A1`,
        sourceId: upSrc.id,
        sourceName: upSrc.name,
        productId: f.prod.id,
        specId: 'std',
        quantity: 1,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const finChild = await finalizeOrderDeliveryWithCards(env, {
      localOrderNo: childOrderNo,
      cards: ['UP-CHILD-CARD-1'],
      upstreamSourceId: upSrc.id,
      upstreamOrderNo: 'SUP-CHILD-1',
      upstreamCostTotal: 50,
      upstreamOrderRowId: upChild.id,
    });
    expect(finChild.ok).toBe(true);

    // 子站长余额保持 300 - 80 = 220（无 retail 重复入账），上级仅收 1 次 b2b_api 极差 ¥20
    const [childAfter] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    const [parentAfter] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    expect(childAfter.balance).toBe(220);
    expect(parentAfter.balance).toBe(20);
    const [childOrdAfter] = await f.db.select().from(orders).where(eq(orders.orderNo, childOrderNo));
    expect(childOrdAfter.commissionAmount).toBe(20);
    const childLedgers = await f.db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, childOrderNo));
    expect(childLedgers).toHaveLength(1);
    expect(childLedgers[0].rewardType).toBe('b2b_wholesale_spread');
  });

  it('D1-DIRECT-COLLECT-RETRY-CONCURRENT 并发补扣底价仅扣1次 & 补扣后缺货必原子退还底价', async () => {
    const f = await setupHierarchyFixture({ sellerBalance: 100, parentBalance: 0 });
    await f.db.insert(productCards).values({
      ownerAgentId: 0,
      productId: f.prod.id,
      specId: 'std',
      cardContent: 'RETRY-CARD-001',
      status: 'available',
    });

    // 场景 A：1 张卡密下并发两次调用 retry-funding
    const orderOk = 'AH-DC-RETRY-OK';
    await f.db.insert(orders).values({
      orderNo: orderOk,
      agentId: f.childAgent.id,
      tenantSlug: f.childAgent.slug,
      contactEmail: 'retry-ok@example.test',
      productId: f.prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: f.prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      status: 'awaiting_agent_funding',
      paymentMethod: 'epay',
    });

    const callRetry = (orderNo: string) =>
      getRuntime().worker.fetch(
        `http://${f.childAgent.slug}.localhost/api/agent/orders/${orderNo}/retry-funding`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${f.childToken}` },
        }
      );

    const [r1, r2] = await Promise.all([callRetry(orderOk), callRetry(orderOk)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const [sellerMid] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    expect(sellerMid.balance).toBe(20);
    const [parentMid] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    expect(parentMid.balance).toBe(20);
    expect((await f.db.select().from(orders).where(eq(orders.orderNo, orderOk)))[0].status).toBe('delivered');

    // 场景 B：站长再充值到 ¥100，但库中卡密已耗尽（无货），补扣底价后缺货必原子退还底价
    await f.db.update(users).set({ balance: 100 }).where(eq(users.id, f.childUserId));
    const orderOos = 'AH-DC-RETRY-OOS';
    await f.db.insert(orders).values({
      orderNo: orderOos,
      agentId: f.childAgent.id,
      tenantSlug: f.childAgent.slug,
      contactEmail: 'retry-oos@example.test',
      productId: f.prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: f.prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      status: 'awaiting_agent_funding',
      paymentMethod: 'epay',
    });

    const oosRes = await callRetry(orderOos);
    expect(oosRes.status).toBe(409);

    const [ordOosAfter] = await f.db.select().from(orders).where(eq(orders.orderNo, orderOos));
    expect(ordOosAfter.status).toBe('fulfillment_failed');

    // 站长底价 ¥80 必须已原子退还，余额恢复 ¥100，且上级未新增分润
    const [sellerEnd] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    expect(sellerEnd.balance).toBe(100);
    const [parentEnd] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    expect(parentEnd.balance).toBe(20);

    const refundTxs = await f.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.refNo, orderOos));
    expect(refundTxs.map((t) => ({ type: t.type, amount: t.amount }))).toEqual([
      { type: 'order_pay', amount: -80 },
      { type: 'refund', amount: 80 },
    ]);
  });

  it('D1-APPROVE-RISK-DIRECT-COLLECT-REENTRY 风控放行直收+秒杀并发缺货回滚后二次放行绝不免扣底价', async () => {
    const setup = await getRuntime().worker.fetch('/api/setup/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        setup_secret: D1_TEST_SETUP_SECRET,
        admin_email: 'd1-rkdc-admin@example.test',
        admin_password: 'LocalD1AdminPassword123!',
        admin_display_name: '风控直收管理员',
        brand_name: '直收风控测试站',
      }),
    });
    const setupBody = (await setup.json()) as { token: string };
    expect(setup.status).toBe(200);

    const f = await setupHierarchyFixture({ sellerBalance: 200, parentBalance: 0 });
    await f.db
      .update(products)
      .set({
        flashSalePrice: 85,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 2,
        flashSaleSold: 0,
      })
      .where(eq(products.id, f.prod.id));

    // 仅放 1 张普通卡密，制造两笔 risk_review 订单并发放行抢同一张卡的并发缺货回滚场景
    await f.db.insert(productCards).values({
      ownerAgentId: 0,
      productId: f.prod.id,
      specId: 'std',
      cardContent: 'D1-RISK-DC-CARD-1',
      status: 'available',
    });

    const snap = JSON.stringify({
      fulfillment: {
        specId: 'std',
        stockMode: 'cards',
        deliveryType: 'auto',
        upstreamOnly: false,
        mainUnitPrice: 100,
        isFlashSale: true,
      },
    });
    const o1 = 'AH-D1-RK-1';
    const o2 = 'AH-D1-RK-2';
    for (const [ordNo, intNo] of [
      [o1, 'PAY-D1-RK-1'],
      [o2, 'PAY-D1-RK-2'],
    ] as const) {
      await f.db.insert(orders).values({
        orderNo: ordNo,
        publicOrderNo: `PUB-${ordNo}`,
        agentId: f.childAgent.id,
        tenantSlug: f.childAgent.slug,
        contactEmail: 'rk-buyer@example.test',
        productId: f.prod.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: f.prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 85,
        totalAmount: 85,
        status: 'risk_review',
        paymentMethod: 'epay',
        paymentIntentNo: intNo,
      });
      await f.db.insert(paymentIntents).values({
        intentNo: intNo,
        bizType: 'order',
        bizRef: ordNo,
        siteAgentId: f.childAgent.id,
        paymentOwnerAgentId: f.childAgent.id,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        currency: 'CNY',
        amountCny: 85,
        payAmount: 85,
        status: 'paid',
        fulfillStatus: 'done',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      });
    }

    const approve = (orderNo: string) =>
      getRuntime().worker.fetch(`/api/admin/orders/${orderNo}/approve-risk`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${setupBody.token}`,
        },
        body: JSON.stringify({ note: '并发放行测试' }),
      });

    // 1. 两笔并发放行竞争唯一 1 张卡密：一笔成功(200)，一笔因并发缺货失败(409)并回滚底价+秒杀+恢复 risk_review
    const [r1, r2] = await Promise.all([approve(o1), approve(o2)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const [ord1Mid] = await f.db.select().from(orders).where(eq(orders.orderNo, o1));
    const [ord2Mid] = await f.db.select().from(orders).where(eq(orders.orderNo, o2));
    const failedOrderNo = ord1Mid.status === 'risk_review' ? o1 : o2;
    const okOrderNo = failedOrderNo === o1 ? o2 : o1;
    expect((await f.db.select().from(orders).where(eq(orders.orderNo, okOrderNo)))[0].status).toBe(
      'delivered'
    );
    expect((await f.db.select().from(orders).where(eq(orders.orderNo, failedOrderNo)))[0].status).toBe(
      'risk_review'
    );
    expect(ord1Mid.orderNo === o1 && ord2Mid.orderNo === o2).toBe(true);

    // 站长净扣除仅 1 笔 ¥80（初始 200 -> 120），秒杀已售 = 1，上级收 ¥20
    const [sellerMid] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    const [parentMid] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    const [prodMid] = await f.db.select().from(products).where(eq(products.id, f.prod.id));
    expect(sellerMid.balance).toBe(120);
    expect(parentMid.balance).toBe(20);
    expect(prodMid.flashSaleSold).toBe(1);

    // 2. 管理员补货 1 张新卡密后，对恢复为 risk_review 的失败单二次放行：不得免扣底价！
    await f.db.insert(productCards).values({
      ownerAgentId: 0,
      productId: f.prod.id,
      specId: 'std',
      cardContent: 'D1-RISK-DC-CARD-2',
      status: 'available',
    });

    const retryApprove = await approve(failedOrderNo);
    expect(retryApprove.status).toBe(200);

    const [ordFailedAfter] = await f.db.select().from(orders).where(eq(orders.orderNo, failedOrderNo));
    const [sellerEnd] = await f.db.select().from(users).where(eq(users.id, f.childUserId));
    const [parentEnd] = await f.db.select().from(users).where(eq(users.id, f.parentUser.id));
    const [prodEnd] = await f.db.select().from(products).where(eq(products.id, f.prod.id));
    expect(ordFailedAfter.status).toBe('delivered');
    expect(sellerEnd.balance).toBe(40);
    expect(parentEnd.balance).toBe(40);
    expect(prodEnd.flashSaleSold).toBe(2);
  });
});
