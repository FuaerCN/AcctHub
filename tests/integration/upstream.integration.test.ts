import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  groupBuySessions,
  orders,
  paymentIntents,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  upstreamItems,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { applyUpstreamItemToLocalProduct } from '../../worker/domains/upstream/upstream.collect.service';
import {
  executeUpstreamProcurement,
  finalizeOrderDeliveryWithCards,
  pollSingleUpstreamOrder,
} from '../../worker/domains/upstream/upstream.fulfillment.service';
import { queryUpstreamOrder } from '../../worker/domains/upstream/upstream.query.adapter';
import {
  claimUpstreamItemForCollectCasRepo,
  mapUpstreamSourceRow,
} from '../../worker/domains/upstream/upstream.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('B6 垂直领域集成测试：Upstream 货源对接、同步、履约故障转移与异常恢复（真实 SQLite/D1 + Drizzle）', () => {
  let ctx: TestAppContext;
  let categoryId: number;
  let productId: number;
  let adminHeaders: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminHeaders = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai', name: 'AI 专区', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'claude', name: 'Claude', sortOrder: 1 })
      .returning();
    categoryId = cat.id;

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'claude-direct',
        title: 'Claude Pro 直采版',
        basePrice: 180,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: '1m', name: '单月独享', price: 180 }]),
        isActive: 1,
      })
      .returning();
    productId = prod.id;

    await ctx.db.insert(agentTiers).values({
      ownerAgentId: 0,
      code: 'v4_partner',
      name: 'V4 战略合伙人',
      levelRank: 4,
      minRecharge: 5000,
      discountRate: 0.72,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. 上游源创建密钥脱敏、目录同步关键词过滤与多规格采集落库（含防亏底价兜底）', async () => {
    // 非管理员访问被拒 403
    const unauth = await ctx.jsonRequest('/api/admin/upstreams');
    expect(unauth.status).toBe(403);

    // 创建沙盒上游源（含排除关键词「内部禁用」）
    const createRes = await ctx.jsonRequest<{ id: number; ok: boolean }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: '沙盒测试上游',
        adapter_type: 'mock_sandbox',
        webhook_secret: 'wh_secret_very_sensitive_12345',
        default_category_id: categoryId,
        filter_rules: { exclude_keywords: ['内部禁用'] },
        pricing_rules: { markup_percent: 10, rounding: 'none' },
      }),
    });
    expect(createRes.status).toBe(200);
    const sourceId = createRes.data.id;

    // 列表返回必须严格脱敏，不会泄露明文 webhook_secret
    const overview = await ctx.jsonRequest<{
      sources: Array<Record<string, unknown>>;
    }>('/api/admin/upstreams', { headers: adminHeaders });
    expect(overview.status).toBe(200);
    const src = overview.data.sources[0];
    expect(src.has_webhook_secret).toBe(true);
    expect(src.webhook_secret_enc).toBeUndefined();
    expect(JSON.stringify(src)).not.toContain('wh_secret_very_sensitive_12345');

    // 执行立即同步：6 条沙盒商品中「内部禁用」自动标记 ignored，其余 pending
    const syncRes = await ctx.jsonRequest<{ ok: boolean; fetched_count: number; skipped_count: number }>(
      `/api/admin/upstreams/${sourceId}/sync`,
      { method: 'POST', headers: adminHeaders }
    );
    expect(syncRes.status).toBe(200);
    expect(syncRes.data.fetched_count).toBe(6);
    expect(syncRes.data.skipped_count).toBe(1);

    // 查看商品列表并采集多规格商品 UP-CLAUDE-PRO-MULTI
    const itemsRes = await ctx.jsonRequest<{
      items: Array<{ id: number; upstream_item_id: string; collect_status: string }>;
    }>(`/api/admin/upstreams/${sourceId}/items`, { headers: adminHeaders });
    const multiItem = itemsRes.data.items.find((i) => i.upstream_item_id === 'UP-CLAUDE-PRO-MULTI');
    const bannedItem = itemsRes.data.items.find((i) => i.upstream_item_id === 'UP-INTERNAL-TEST-99');
    expect(multiItem?.collect_status).toBe('pending');
    expect(bannedItem?.collect_status).toBe('ignored');

    const collectRes = await ctx.jsonRequest<{ ok: boolean; local_product_id: number }>(
      `/api/admin/upstreams/items/${multiItem?.id}`,
      {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ action: 'collect', fulfillment_mode: 'upstream_only' }),
      }
    );
    expect(collectRes.status).toBe(200);
    const localProdId = collectRes.data.local_product_id;

    // 校验防亏底价兜底：上游成本 112，即便加价率仅 10%（123.2），但 V4 最低代理 0.72 折，
    // 所以本地售价必须 >= ceil(112 / 0.72 * 100) / 100 = 155.56！
    const localProd = (await ctx.db.select().from(products).where(eq(products.id, localProdId)))[0];
    expect(localProd.basePrice).toBeGreaterThanOrEqual(155.56);

    // 校验自动生成 2 条多规格 SKU 路由绑定
    const bindings = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, localProdId));
    expect(bindings).toHaveLength(2);
  });

  it('2. 多源故障转移、异步锁单防双采、Webhook 强制验签与主动查单交付闭环', async () => {
    // 源 A（priority=1, always_fail） + 源 B（priority=2, normal）
    const sA = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '故障主源A', adapter_type: 'mock_sandbox', sandbox_mode: 'always_fail' }),
    });
    const sB = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '正常备源B', adapter_type: 'mock_sandbox', sandbox_mode: 'normal' }),
    });

    await ctx.jsonRequest('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: '1m',
        source_id: sA.data.id,
        upstream_item_id: 'SKU-A',
        priority: 1,
        cached_cost: 90,
        cached_stock: 10,
      }),
    });
    await ctx.jsonRequest('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: '1m',
        source_id: sB.data.id,
        upstream_item_id: 'SKU-B',
        priority: 2,
        cached_cost: 95,
        cached_stock: 10,
      }),
    });

    // 明确失败时自动切源到源 B 出卡
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-FAILOVER-1',
      contactEmail: 'buyer@example.com',
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      paymentMethod: 'balance',
      status: 'processing',
    });
    const failOver = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: 'ORD-FAILOVER-1',
      productId,
      specId: '1m',
      quantity: 1,
      contactEmail: 'buyer@example.com',
      originUrl: 'https://test.local',
    });
    expect(failOver.status).toBe('delivered');
    expect(failOver.upstreamSourceId).toBe(sB.data.id);
    expect(failOver.cards).toHaveLength(1);

    // 异步源 C（always_async，priority=0）测试 Webhook 验签与交付
    const whSecret = 'up_wh_key_2026';
    const sC = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: '异步源C',
        adapter_type: 'mock_sandbox',
        sandbox_mode: 'always_async',
        webhook_secret: whSecret,
      }),
    });
    await ctx.jsonRequest('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: '1m',
        source_id: sC.data.id,
        upstream_item_id: 'SKU-C',
        priority: 0,
        cached_cost: 88,
        cached_stock: 10,
      }),
    });

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-ASYNC-1',
      contactEmail: 'async@example.com',
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      specName: '单月独享',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
    });

    const asyncOutcome = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: 'ORD-ASYNC-1',
      productId,
      specId: '1m',
      quantity: 1,
      contactEmail: 'async@example.com',
      originUrl: 'https://test.local',
    });
    // 异步态严禁切源，直接锁定 upstream_pending
    expect(asyncOutcome.status).toBe('upstream_pending');
    expect(asyncOutcome.upstreamSourceId).toBe(sC.data.id);

    // 错误签名 Webhook 必须返回 401
    const badWh = await ctx.jsonRequest(`/api/webhooks/upstream/${sC.data.id}`, {
      method: 'POST',
      body: JSON.stringify({
        out_trade_no: 'ORD-ASYNC-1-A1',
        status: 'succeeded',
        cards: ['FAKE-CARD'],
        sign: 'deadbeef',
      }),
    });
    expect(badWh.status).toBe(401);

    // 合法签名 Webhook 自动完结交付
    const whPayload: Record<string, unknown> = {
      out_trade_no: 'ORD-ASYNC-1-A1',
      trade_no: asyncOutcome.upstreamOrderNo,
      status: 'succeeded',
      cards: ['REAL-WEBHOOK-CARD-001'],
      cost: 88,
    };
    whPayload.sign = await signUpstreamParams('hmac_sha256', whPayload, whSecret);
    const okWh = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `/api/webhooks/upstream/${sC.data.id}`,
      { method: 'POST', body: JSON.stringify(whPayload) }
    );
    expect(okWh.status).toBe(200);
    expect(okWh.data.status).toBe('delivered');

    const deliveredOrder = (await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-ASYNC-1')))[0];
    expect(deliveredOrder.status).toBe('delivered');
    expect(
      await readDeliveryPayload(ctx.env, deliveredOrder.orderNo, deliveredOrder.deliveredPayload)
    ).toContain('REAL-WEBHOOK-CARD-001');
  });

  it('3. 预拉囤货入库、异常订单 CAS 退款冲正多级分润与售后工单换新及删源清理', async () => {
    const srcRes = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: '囤货与换新源', adapter_type: 'mock_sandbox', sandbox_mode: 'normal' }),
    });
    const sourceId = srcRes.data.id;

    const bindRes = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: '1m',
        source_id: sourceId,
        upstream_item_id: 'SKU-PULL',
        cached_cost: 80,
        cached_stock: 20,
      }),
    });

    // 1) 模拟货源不能把演示卡密写入真实库存。
    const pullRes = await ctx.jsonRequest(`/api/admin/upstreams/bindings/${bindRes.data.id}/pull-cards`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ quantity: 3 }),
    });
    expect(pullRes.status).toBe(400);
    const localCards = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(localCards).toHaveLength(0);

    // 2) 异常失败订单 CAS 退款至买家余额 + 完整冲正代理分润 + 严防迟到 Webhook 覆盖已退款订单
    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'refund-buyer@example.com', displayName: '买家测试', passwordHash: 'x', balance: 10 })
      .returning();
    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'refund-agent@example.com',
        displayName: '代理测试',
        passwordHash: 'x',
        role: 'agent',
        balance: 50,
      })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'refund-shop',
        brandName: '冲正分站',
        apiKey: 'ah_agent_ref_1',
        totalRevenue: 180,
        totalCommission: 30,
        status: 'active',
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-FAIL-REFUND',
      userId: buyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      specName: '单月独享',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      commissionAmount: 30,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'fulfillment_failed',
    });
    await ctx.db.insert(commissionLedger).values({
      orderNo: 'ORD-FAIL-REFUND',
      beneficiaryAgentId: agent.id,
      sourceAgentId: agent.id,
      hopDistance: 0,
      rewardType: 'direct_sale',
      amount: 30,
      note: '测试分润',
    });

    const ref1 = await ctx.jsonRequest<{ ok: boolean; refundedToWallet: boolean; amount: number }>(
      '/api/admin/upstreams/local-orders/ORD-FAIL-REFUND/refund-balance',
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({ note: '上游缺货退款' }) }
    );
    expect(ref1.status).toBe(200);
    expect(ref1.data.refundedToWallet).toBe(true);
    expect(ref1.data.amount).toBe(180);

    // 二次退款必须被拒 400
    const ref2 = await ctx.jsonRequest('/api/admin/upstreams/local-orders/ORD-FAIL-REFUND/refund-balance', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(ref2.status).toBe(400);

    // 验证买家余额 10+180=190，代理余额 50-30=20，代理总佣金归 0
    const buyerAfter = (await ctx.db.select().from(users).where(eq(users.id, buyer.id)))[0];
    const agentUserAfter = (await ctx.db.select().from(users).where(eq(users.id, agentUser.id)))[0];
    expect(buyerAfter.balance).toBe(190);
    expect(agentUserAfter.balance).toBe(20);

    // 迟到回调禁止覆盖已退款订单
    const lateFinalize = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-FAIL-REFUND',
      cards: ['LATE-CARD'],
    });
    expect(lateFinalize.ok).toBe(false);

    // 3) 售后工单向上游一键补采换新
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-REPLACE-1',
      contactEmail: 'vip@example.com',
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      specName: '单月独享',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'OLD-BROKEN-CARD',
    });
    const [tk] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-UP-001',
        siteAgentId: 0,
        contactEmail: 'vip@example.com',
        orderNo: 'ORD-REPLACE-1',
        subject: '账号掉订阅求换新',
        status: 'open',
      })
      .returning();

    const repRes = await ctx.jsonRequest<{ ok: boolean; cards: string[] }>(
      `/api/admin/upstreams/tickets/${tk.id}/replace-via-upstream`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({ quantity: 1 }) }
    );
    expect(repRes.status).toBe(200);
    expect(repRes.data.cards).toHaveLength(1);

    const tkAfter = (await ctx.db.select().from(supportTickets).where(eq(supportTickets.id, tk.id)))[0];
    expect(tkAfter.status).toBe('resolved');

    // 4) 删除上游源时，自动终止残留的 pending 上游采购单防阻塞 Cron 队头
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: 'ORD-ORPHAN',
      attemptNo: 1,
      idempotencyOutTradeNo: 'ORD-ORPHAN-A1',
      sourceId,
      sourceName: '囤货与换新源',
      status: 'pending',
    });
    const delRes = await ctx.jsonRequest(`/api/admin/upstreams/${sourceId}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    const orphanAfter = (
      await ctx.db
        .select()
        .from(upstreamOrders)
        .where(eq(upstreamOrders.idempotencyOutTradeNo, 'ORD-ORPHAN-A1'))
    )[0];
    expect(orphanAfter.status).toBe('failed');
  });

  it('4. 主站代理批发价走上游异步出卡补派上级极差 + 多规格涨价/锁价防亏熔断告警 + 并发采集 CAS 拦截', async () => {
    // 1) 主站二级代理按批发价在主站下单走上游异步出卡 -> 完结时必补派上级极差 (NEW-5)
    const [topUser] = await ctx.db
      .insert(users)
      .values({ email: 'up-top-agent@example.com', displayName: '总代', passwordHash: 'x', balance: 0 })
      .returning();
    const [topTier] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'top_v5', name: '总代V5', levelRank: 5, discountRate: 0.6 })
      .returning();
    const [topAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: topUser.id,
        tierId: topTier.id,
        slug: 'up-top',
        brandName: '总代站',
        apiKey: 'up-top-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const [subUser] = await ctx.db
      .insert(users)
      .values({ email: 'up-sub-agent@example.com', displayName: '子代', passwordHash: 'x', balance: 0 })
      .returning();
    const [subTier] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'sub_v2', name: '子代V2', levelRank: 2, discountRate: 0.8 })
      .returning();
    const [subAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: subUser.id,
        tierId: subTier.id,
        parentAgentId: topAgent.id,
        ancestorPath: `/${topAgent.id}/`,
        slug: 'up-sub',
        brandName: '子代站',
        apiKey: 'up-sub-key',
        status: 'active',
      })
      .returning();

    const mainWholesaleOrderNo = 'ORD-MAIN-WHOLESALE-UP-1';
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-MAIN-WS-1',
      bizType: 'order',
      bizRef: mainWholesaleOrderNo,
      userId: subUser.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 144,
      payAmount: 144,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: subAgent.id,
        fulfillment: { mainUnitPrice: 180 },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: mainWholesaleOrderNo,
      userId: subUser.id,
      agentId: null,
      contactEmail: subUser.email,
      productId,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      specName: '单月独享',
      quantity: 1,
      unitPrice: 144,
      totalAmount: 144,
      commissionAmount: 0,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-MAIN-WS-1',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const finRes = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: mainWholesaleOrderNo,
      cards: ['MAIN-WS-UP-CARD-1'],
      upstreamOrderNo: 'SUP-WS-1',
      upstreamCostTotal: 80,
    });
    expect(finRes.ok).toBe(true);

    // 上级总代必须收到 (0.8 - 0.6) * 180 = ¥36 极差利润
    const [topUserAfter] = await ctx.db.select().from(users).where(eq(users.id, topUser.id));
    expect(topUserAfter.balance).toBe(36);
    const ledgers = await ctx.db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, mainWholesaleOrderNo));
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0].amount).toBe(36);

    // 2) 多规格单一规格涨价熔断 & 锁价单规格防亏告警 & 并发采集 CAS 拦截 (NEW-6)
    const [srcRow] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: '多规格熔断测试源',
        adapterType: 'mock_sandbox',
        baseUrl: 'https://mock.upstream.test',
        pricingRulesJson: JSON.stringify({ markup_percent: 25, price_spike_guard_pct: 30 }),
        defaultCategoryId: categoryId,
      })
      .returning();
    const mappedSrc = mapUpstreamSourceRow(srcRow);

    const [upItem] = await ctx.db
      .insert(upstreamItems)
      .values({
        sourceId: srcRow.id,
        upstreamItemId: 'MULTI-SPIKE-SKU',
        rawTitle: '多规格 AI 会员',
        rawPrice: 100,
        rawStock: 10,
        rawStatus: 'active',
        rawSpecsJson: JSON.stringify([
          { id: '1m', name: '月卡', price: 100, stock: 5 },
          { id: '3m', name: '季卡', price: 200, stock: 5 },
        ]),
        collectStatus: 'pending',
        targetCategoryId: categoryId,
      })
      .returning();

    // 并发两次执行 CAS 采集占位：仅允许 1 次抢占成功，严防建出重复本地商品
    const [cas1, cas2] = await Promise.all([
      claimUpstreamItemForCollectCasRepo(ctx.db, upItem.id),
      claimUpstreamItemForCollectCasRepo(ctx.db, upItem.id),
    ]);
    expect([cas1, cas2].sort()).toEqual([false, true]);

    // 还原为 pending 后走 API 采集，并验证并发请求不会创建多份本地商品
    await ctx.db
      .update(upstreamItems)
      .set({ collectStatus: 'pending' })
      .where(eq(upstreamItems.id, upItem.id));

    const [col1, col2] = await Promise.all([
      ctx.jsonRequest(`/api/admin/upstreams/items/${upItem.id}`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ action: 'collect', target_category_id: categoryId }),
      }),
      ctx.jsonRequest(`/api/admin/upstreams/items/${upItem.id}`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ action: 'collect', target_category_id: categoryId }),
      }),
    ]);
    expect(col1.status === 200 || col2.status === 200).toBe(true);
    const createdProducts = await ctx.db
      .select()
      .from(products)
      .where(eq(products.upstreamItemId, 'MULTI-SPIKE-SKU'));
    expect(createdProducts).toHaveLength(1);

    const [collectedItem] = await ctx.db.select().from(upstreamItems).where(eq(upstreamItems.id, upItem.id));
    expect(collectedItem.localProductId).toBeTruthy();

    // 主价未变(仍是100)，但第2个规格 3m 成本从 200 暴涨至 350 (+75% > 30%) -> 触发多规格涨价熔断告警
    const spikeAlerts: string[] = [];
    await applyUpstreamItemToLocalProduct(
      ctx.env,
      mappedSrc,
      {
        id: collectedItem.id,
        upstream_item_id: collectedItem.upstreamItemId,
        raw_title: collectedItem.rawTitle,
        raw_price: 100,
        raw_stock: 10,
        raw_status: 'active',
        raw_specs_json: JSON.stringify([
          { id: '1m', name: '月卡', price: 100, stock: 5 },
          { id: '3m', name: '季卡', price: 350, stock: 5 },
        ]),
        raw_description: '',
        local_product_id: collectedItem.localProductId,
        target_category_id: categoryId,
        lock_local_price: 0,
        lock_local_content: 0,
      },
      spikeAlerts
    );
    expect(spikeAlerts.some((a) => a.includes('涨价熔断') && a.includes('季卡'))).toBe(true);

    // 锁价模式下单个规格成本超过最低代理折价 -> 压入防亏熔断告警
    const floorAlerts: string[] = [];
    await applyUpstreamItemToLocalProduct(
      ctx.env,
      mappedSrc,
      {
        id: collectedItem.id,
        upstream_item_id: collectedItem.upstreamItemId,
        raw_title: collectedItem.rawTitle,
        raw_price: 100,
        raw_stock: 10,
        raw_status: 'active',
        raw_specs_json: JSON.stringify([
          { id: '1m', name: '月卡', price: 100, stock: 5 },
          { id: '3m', name: '季卡', price: 250, stock: 5 },
        ]),
        raw_description: '',
        local_product_id: collectedItem.localProductId,
        target_category_id: categoryId,
        lock_local_price: 1,
        lock_local_content: 0,
      },
      floorAlerts
    );
    expect(floorAlerts.some((a) => a.includes('防亏熔断') && a.includes('季卡'))).toBe(true);
  });

  it('5. NEW-6 连续两轮涨价熔断绝不污染 upstreamCost 基线且持久维持熔断状态', async () => {
    const [srcRow] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: '连续熔断测试源',
        adapterType: 'mock_sandbox',
        baseUrl: 'https://mock-spike.example.com',
        pricingRulesJson: JSON.stringify({ markup_percent: 25, price_spike_guard_pct: 30 }),
        defaultCategoryId: categoryId,
      })
      .returning();
    const mappedSrc = mapUpstreamSourceRow(srcRow);

    const [upItem] = await ctx.db
      .insert(upstreamItems)
      .values({
        sourceId: srcRow.id,
        upstreamItemId: 'SINGLE-SPIKE-BASE',
        rawTitle: '单规格基线保护商品',
        rawPrice: 100,
        rawStock: 10,
        rawStatus: 'active',
        rawSpecsJson: '[]',
        collectStatus: 'pending',
        targetCategoryId: categoryId,
      })
      .returning();

    // 首次采集入库：costPrice = 100, upstreamCost = 100
    const first = await applyUpstreamItemToLocalProduct(
      ctx.env,
      mappedSrc,
      {
        id: upItem.id,
        upstream_item_id: upItem.upstreamItemId,
        raw_title: upItem.rawTitle,
        raw_price: 100,
        raw_stock: 10,
        raw_status: 'active',
        raw_specs_json: '[]',
        raw_description: '',
        local_product_id: null,
        target_category_id: categoryId,
        lock_local_price: 0,
        lock_local_content: 0,
      },
      []
    );
    expect(first.productId).toBeGreaterThan(0);

    // 第 1 轮涨价至 180（+80% > 30%）：触发熔断且保留原成本基线 100
    const alerts1: string[] = [];
    await applyUpstreamItemToLocalProduct(
      ctx.env,
      mappedSrc,
      {
        id: upItem.id,
        upstream_item_id: upItem.upstreamItemId,
        raw_title: upItem.rawTitle,
        raw_price: 180,
        raw_stock: 10,
        raw_status: 'active',
        raw_specs_json: '[]',
        raw_description: '',
        local_product_id: first.productId,
        target_category_id: categoryId,
        lock_local_price: 0,
        lock_local_content: 0,
      },
      alerts1
    );
    expect(alerts1.some((a) => a.includes('涨价熔断'))).toBe(true);
    const [prodR1] = await ctx.db.select().from(products).where(eq(products.id, first.productId));
    expect(prodR1.costPrice).toBe(100);
    expect(prodR1.upstreamCost).toBe(100);
    const [bindR1] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, first.productId));
    expect(bindR1.isEnabled).toBe(0);
    expect(bindR1.circuitBrokenReason).toContain('涨价熔断');

    // 第 2 轮成本仍维持 180：基线仍是 100，继续触发熔断且不会清除 circuitBrokenReason
    const alerts2: string[] = [];
    await applyUpstreamItemToLocalProduct(
      ctx.env,
      mappedSrc,
      {
        id: upItem.id,
        upstream_item_id: upItem.upstreamItemId,
        raw_title: upItem.rawTitle,
        raw_price: 180,
        raw_stock: 10,
        raw_status: 'active',
        raw_specs_json: '[]',
        raw_description: '',
        local_product_id: first.productId,
        target_category_id: categoryId,
        lock_local_price: 0,
        lock_local_content: 0,
      },
      alerts2
    );
    expect(alerts2.some((a) => a.includes('涨价熔断'))).toBe(true);
    const [prodR2] = await ctx.db.select().from(products).where(eq(products.id, first.productId));
    expect(prodR2.costPrice).toBe(100);
    expect(prodR2.upstreamCost).toBe(100);
    const [bindR2] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, first.productId));
    expect(bindR2.isEnabled).toBe(0);
    expect(bindR2.circuitBrokenReason).toContain('涨价熔断');
  });

  it('6. NEW-8 查单适配器 total_deducted 优先与成本双向同步、缺件继续 pending、failed 立即失败及 30 次自动转 orphan', async () => {
    const [srcRow] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'HTTP查单源',
        adapterType: 'custom_http',
        baseUrl: 'https://supplier.example.com/api/order',
        queryOrderUrl: 'https://supplier.example.com/api/query',
        authMode: 'none',
        status: 'active',
      })
      .returning();
    const mappedSrc = mapUpstreamSourceRow(srcRow);

    let mockQueryMode: 'delivered_cost' | 'partial_cards' | 'failed' | 'pending' = 'delivered_cost';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (mockQueryMode === 'delivered_cost') {
          return new Response(
            JSON.stringify({
              data: {
                status: 'delivered',
                trade_no: 'SUP-REAL-001',
                cards: ['QUERY-CARD-001'],
                amount: 999,
                total_deducted: 42.5,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (mockQueryMode === 'partial_cards') {
          return new Response(
            JSON.stringify({
              data: { status: 'delivered', cards: ['ONLY-ONE-CARD'] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (mockQueryMode === 'failed') {
          return new Response(
            JSON.stringify({
              data: { status: 'failed' },
              msg: '上游已明确拒单',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: { status: 'pending' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    // 1) data.total_deducted 优先于 data.amount，且同步更新 orders.upstreamCostTotal 与 upstream_orders.upstreamCost
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-Q-COST-1',
      contactEmail: 'q1@example.com',
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: srcRow.id,
      upstreamCostTotal: 90,
      upstreamStatus: 'pending',
    });
    const [upCostRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-Q-COST-1',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-Q-COST-1-A1',
        sourceId: srcRow.id,
        sourceName: srcRow.name,
        productId,
        specId: '1m',
        quantity: 1,
        upstreamCost: 90,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const pollOk = await pollSingleUpstreamOrder(ctx.env, upCostRow.id, 'https://shop.example.com');
    expect(pollOk.status).toBe('succeeded');
    expect(pollOk.cards).toEqual(['QUERY-CARD-001']);
    const [ordCostAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-Q-COST-1'));
    const [upCostAfter] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upCostRow.id));
    expect(ordCostAfter.upstreamCostTotal).toBe(42.5);
    expect(upCostAfter.upstreamCost).toBe(42.5);

    // 2) cards.length < qty 时保持 pending
    mockQueryMode = 'partial_cards';
    const partialRes = await queryUpstreamOrder(ctx.env, mappedSrc, {
      outTradeNo: 'ORD-PARTIAL-A1',
      quantity: 2,
    });
    expect(partialRes.status).toBe('pending');

    // 3) status: 'failed' 立即转 failed 且本地单立即置为 fulfillment_failed
    mockQueryMode = 'failed';
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-Q-FAIL-1',
      contactEmail: 'qf@example.com',
      productId,
      productTitle: 'Claude Pro 直采版',
      specId: '1m',
      quantity: 1,
      unitPrice: 180,
      totalAmount: 180,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: srcRow.id,
      upstreamStatus: 'pending',
    });
    const [upFailRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-Q-FAIL-1',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-Q-FAIL-1-A1',
        sourceId: srcRow.id,
        sourceName: srcRow.name,
        productId,
        specId: '1m',
        quantity: 1,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const pollFail = await pollSingleUpstreamOrder(ctx.env, upFailRow.id);
    expect(pollFail.status).toBe('failed');
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-Q-FAIL-1')))[0].status).toBe(
      'fulfillment_failed'
    );

    // 4) 第 30 次 pending 自动转为 orphan
    mockQueryMode = 'pending';
    const [upOrphanRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-Q-ORPHAN-30',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-Q-ORPHAN-30-A1',
        sourceId: srcRow.id,
        sourceName: srcRow.name,
        productId,
        specId: '1m',
        quantity: 1,
        retryCount: 29,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();
    const pollOrphan = await pollSingleUpstreamOrder(ctx.env, upOrphanRow.id);
    expect(pollOrphan.status).toBe('orphan');
    expect(
      (await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrphanRow.id)))[0].status
    ).toBe('orphan');
  });

  it('7. NEW-5 主站批发异步出卡：中间封禁防吞并+推广金混付等比例缩减，且严禁下级代理主站秒杀价误派极差', async () => {
    // 构造 3 级链 L1(0.60, active) -> L2(0.75, suspended) -> L3(0.85, active)
    const [u1] = await ctx.db
      .insert(users)
      .values({ email: 'n5-l1@example.test', displayName: 'L1', passwordHash: 'x', balance: 0 })
      .returning();
    const [u2] = await ctx.db
      .insert(users)
      .values({ email: 'n5-l2@example.test', displayName: 'L2', passwordHash: 'x', balance: 0 })
      .returning();
    const [u3] = await ctx.db
      .insert(users)
      .values({ email: 'n5-l3@example.test', displayName: 'L3', passwordHash: 'x', balance: 0 })
      .returning();

    const [t1] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'n5_t1', name: 'L1V', levelRank: 6, discountRate: 0.6 })
      .returning();
    const [t2] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'n5_t2', name: 'L2V', levelRank: 3, discountRate: 0.75 })
      .returning();
    const [t3] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'n5_t3', name: 'L3V', levelRank: 1, discountRate: 0.85 })
      .returning();

    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: u1.id,
        tierId: t1.id,
        slug: 'n5-a1',
        brandName: 'L1站',
        apiKey: 'n5-k1',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();
    const [a2] = await ctx.db
      .insert(agents)
      .values({
        userId: u2.id,
        tierId: t2.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 'n5-a2',
        brandName: 'L2站',
        apiKey: 'n5-k2',
        status: 'suspended',
      })
      .returning();
    const [a3] = await ctx.db
      .insert(agents)
      .values({
        userId: u3.id,
        tierId: t3.id,
        parentAgentId: a2.id,
        ancestorPath: `/${a1.id}/${a2.id}/`,
        slug: 'n5-a3',
        brandName: 'L3站',
        apiKey: 'n5-k3',
        status: 'active',
      })
      .returning();

    const [n5Prod] = await ctx.db
      .insert(products)
      .values({
        categoryId,
        slug: 'n5-prod',
        title: 'N5异步商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准', price: 100 }]),
        isActive: 1,
      })
      .returning();

    // 场景 A：L3 购买 3 件（baseMainTotal=300, sellerCostFloor=255），推广金抵扣 85 后实付 totalAmount=170
    // L2 封禁得 0 不被吞并；L1 极差 (75-60)*3 = 45 按比例 170/255 = 2/3 缩减为 30.00
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-N5-PROMO-1',
      bizType: 'order',
      bizRef: 'ORD-N5-PROMO-1',
      userId: u3.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 170,
      payAmount: 170,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: a3.id,
        fulfillment: { mainUnitPrice: 100 },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-N5-PROMO-1',
      userId: u3.id,
      agentId: null,
      contactEmail: u3.email,
      productId: n5Prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: n5Prod.title,
      specId: 'std',
      quantity: 3,
      unitPrice: 85,
      totalAmount: 170,
      promoUsedAmount: 85,
      commissionAmount: 0,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-N5-PROMO-1',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const resA = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-N5-PROMO-1',
      cards: ['N5-C1', 'N5-C2', 'N5-C3'],
      upstreamOrderNo: 'SUP-N5-1',
      upstreamCostTotal: 120,
    });
    expect(resA.ok).toBe(true);
    expect((await ctx.db.select().from(users).where(eq(users.id, u2.id)))[0].balance).toBe(0);
    expect((await ctx.db.select().from(users).where(eq(users.id, u1.id)))[0].balance).toBe(30);

    // 场景 B：非主站直属下级代理 L3 在主站以秒杀价 60 购买标价 100 商品走余额异步出卡（无 payment_intent）
    // 由 canBuyAtAgentPrice(0, L3) === false，严禁误派 b2b_wholesale_spread
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-N5-FLASH-MAIN-1',
      userId: u3.id,
      agentId: null,
      contactEmail: u3.email,
      productId: n5Prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: n5Prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      commissionAmount: 0,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });
    const resB = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-N5-FLASH-MAIN-1',
      cards: ['N5-FLASH-C1'],
      upstreamOrderNo: 'SUP-N5-FLASH-1',
      upstreamCostTotal: 50,
    });
    expect(resB.ok).toBe(true);
    expect((await ctx.db.select().from(users).where(eq(users.id, u1.id)))[0].balance).toBe(30);
    expect(
      await ctx.db.select().from(commissionLedger).where(eq(commissionLedger.orderNo, 'ORD-N5-FLASH-MAIN-1'))
    ).toHaveLength(0);
  });

  it('8. Challenge 4：分站代销拼团上游异步交付优先取 session.groupPrice（含存量污染快照纠偏、多级极差与优惠券守恒）', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId,
        slug: 'c4-int-gb-prod',
        title: 'C4拼团集成测试商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        isActive: 1,
      })
      .returning();

    const [tParent] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'c4i_p', name: 'C4集成总代', levelRank: 3, discountRate: 0.6 })
      .returning();
    const [tChild] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'c4i_c', name: 'C4集成分站', levelRank: 1, discountRate: 0.8 })
      .returning();

    const [l1User] = await ctx.db
      .insert(users)
      .values({
        email: 'c4i-l1@example.test',
        displayName: 'L1',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l1Agent] = await ctx.db
      .insert(agents)
      .values({
        userId: l1User.id,
        tierId: tParent.id,
        slug: 'c4i-l1',
        brandName: 'L1站',
        apiKey: 'c4i-k1',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const [l2User] = await ctx.db
      .insert(users)
      .values({
        email: 'c4i-l2@example.test',
        displayName: 'L2',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l2Agent] = await ctx.db
      .insert(agents)
      .values({
        userId: l2User.id,
        tierId: tChild.id,
        parentAgentId: l1Agent.id,
        ancestorPath: `/${l1Agent.id}/`,
        slug: 'c4i-l2',
        brandName: 'L2站',
        apiKey: 'c4i-k2',
        status: 'active',
      })
      .returning();

    const [soloUser] = await ctx.db
      .insert(users)
      .values({
        email: 'c4i-solo@example.test',
        displayName: '独立分站',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [soloAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: soloUser.id,
        tierId: tChild.id,
        slug: 'c4i-solo',
        brandName: '独立站',
        apiKey: 'c4i-ks',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'c4i-buyer@example.test', displayName: '买家', passwordHash: 'x', balance: 0 })
      .returning();

    const [gbSessSolo] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'C4ISOLO',
        siteAgentId: soloAgent.id,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: buyer.id,
        leaderName: '买家',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
      })
      .returning();

    // 1) 独立 0.8 折分站：即使历史在途 payment_intent 快照仍写着 mainUnitPrice=100，仍应优先以 session.groupPrice=50 算得佣金 10
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-C4I-LEGACY-SNAP',
      bizType: 'order',
      bizRef: 'ORD-C4I-SOLO-EPAY',
      userId: buyer.id,
      siteAgentId: soloAgent.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: 0,
        fulfillment: { mainUnitPrice: 100, groupBuyMode: 'join', groupBuyCode: 'C4ISOLO' },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-C4I-SOLO-EPAY',
      userId: buyer.id,
      agentId: soloAgent.id,
      tenantSlug: soloAgent.slug,
      contactEmail: buyer.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      commissionAmount: 0,
      groupBuySessionId: gbSessSolo.id,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-C4I-LEGACY-SNAP',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const soloFin = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-C4I-SOLO-EPAY',
      cards: ['C4I-SOLO-CARD-1'],
      upstreamOrderNo: 'SUP-C4I-1',
      upstreamCostTotal: 25,
    });
    expect(soloFin.ok).toBe(true);
    const [soloOrderAfter] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-C4I-SOLO-EPAY'));
    expect(soloOrderAfter.commissionAmount).toBe(10);
    expect((await ctx.db.select().from(users).where(eq(users.id, soloUser.id)))[0].balance).toBe(10);

    // 2) 多级代理（L1 0.6 -> L2 0.8）使用 4 元优惠券 + 5 元推广金混付（实付 41 > 底价 40），走 balance 上游异步出卡：
    //    L2 利润 = 41 - 40 = 1，L1 极差 = (0.8 - 0.6) * 50 = 10，commissionAmount = 11，总派发 11 <= 41
    const [gbSessChain] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'C4ICHAIN',
        siteAgentId: l2Agent.id,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: buyer.id,
        leaderName: '买家',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-C4I-CHAIN-BAL',
      userId: buyer.id,
      agentId: l2Agent.id,
      tenantSlug: l2Agent.slug,
      contactEmail: buyer.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 41,
      couponCode: 'C4GB4',
      couponDiscount: 4,
      promoUsedAmount: 5,
      discountAmount: 4,
      commissionAmount: 0,
      groupBuySessionId: gbSessChain.id,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const chainFin = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-C4I-CHAIN-BAL',
      cards: ['C4I-CHAIN-CARD-1'],
      upstreamOrderNo: 'SUP-C4I-2',
      upstreamCostTotal: 25,
    });
    expect(chainFin.ok).toBe(true);
    const [chainOrderAfter] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-C4I-CHAIN-BAL'));
    expect(chainOrderAfter.commissionAmount).toBe(11);
    expect((await ctx.db.select().from(users).where(eq(users.id, l2User.id)))[0].balance).toBe(1);
    expect((await ctx.db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(10);

    // 3) 主站直属下级代理 L1 在主站以 balance 拼团价 50 购买该商品（无上游批发意象）：严禁误派上级极差
    const [gbSessMain] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'C4IMAIN',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: l2User.id,
        leaderName: 'L2',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
      })
      .returning();
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-C4I-MAIN-AGENT-GB',
      userId: l2User.id,
      agentId: null,
      contactEmail: l2User.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      commissionAmount: 0,
      groupBuySessionId: gbSessMain.id,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });
    const mainFin = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-C4I-MAIN-AGENT-GB',
      cards: ['C4I-MAIN-CARD-1'],
      upstreamOrderNo: 'SUP-C4I-3',
      upstreamCostTotal: 25,
    });
    expect(mainFin.ok).toBe(true);
    expect((await ctx.db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(10);
    expect(
      await ctx.db
        .select()
        .from(commissionLedger)
        .where(eq(commissionLedger.orderNo, 'ORD-C4I-MAIN-AGENT-GB'))
    ).toHaveLength(0);
  });

  it('9. Challenge 4 Bug B 纵深防御：历史污染快照含 buyer_wholesale_agent_id > 0 的代理拼团单延迟交付仍按零售结算', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId,
        slug: 'bugb-legacy-snap-prod',
        title: 'BugB存量快照纠偏商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        isActive: 1,
      })
      .returning();

    const [tParent] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'bugb_int_p', name: 'BugB集成总代', levelRank: 3, discountRate: 0.6 })
      .returning();
    const [tChild] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'bugb_int_c', name: 'BugB集成子代', levelRank: 1, discountRate: 0.8 })
      .returning();

    const [l1User] = await ctx.db
      .insert(users)
      .values({
        email: 'bugb-int-l1@example.test',
        displayName: 'L1',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l1Agent] = await ctx.db
      .insert(agents)
      .values({
        userId: l1User.id,
        tierId: tParent.id,
        slug: 'bugb-int-l1',
        brandName: 'L1站',
        apiKey: 'bugb-int-k1',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const [l2User] = await ctx.db
      .insert(users)
      .values({
        email: 'bugb-int-l2@example.test',
        displayName: 'L2',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l2Agent] = await ctx.db
      .insert(agents)
      .values({
        userId: l2User.id,
        tierId: tChild.id,
        parentAgentId: l1Agent.id,
        ancestorPath: `/${l1Agent.id}/`,
        slug: 'bugb-int-l2',
        brandName: 'L2站',
        apiKey: 'bugb-int-k2',
        status: 'active',
      })
      .returning();

    const [sessStore] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'BUGBINT1',
        siteAgentId: l1Agent.id,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: l2User.id,
        leaderName: 'L2',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
      })
      .returning();

    // 1) L2 在 L1 分站走 epay 参团的历史污染快照（buyer_wholesale_agent_id=l2Agent.id, mainUnitPrice=100）-> 仍按零售使 L1 获 20
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-BUGB-POLLUTED-L2',
      bizType: 'order',
      bizRef: 'ORD-BUGB-POLLUTED-L2',
      userId: l2User.id,
      siteAgentId: l1Agent.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: l2Agent.id,
        fulfillment: { mainUnitPrice: 100, groupBuyMode: 'start' },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-BUGB-POLLUTED-L2',
      userId: l2User.id,
      agentId: l1Agent.id,
      tenantSlug: l1Agent.slug,
      contactEmail: l2User.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      commissionAmount: 0,
      groupBuySessionId: sessStore.id,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-BUGB-POLLUTED-L2',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const finL2 = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-BUGB-POLLUTED-L2',
      cards: ['BUGB-INT-C1'],
      upstreamOrderNo: 'SUP-BUGB-1',
      upstreamCostTotal: 25,
    });
    expect(finL2.ok).toBe(true);
    expect(
      (await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-BUGB-POLLUTED-L2')))[0]
        .commissionAmount
    ).toBe(20);

    // 2) L1 站长在自己分站 L1 走 epay 参团的历史污染快照（buyer_wholesale_agent_id=l1Agent.id）-> 仍按零售使 L1 获 20（不归零）
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-BUGB-POLLUTED-L1SELF',
      bizType: 'order',
      bizRef: 'ORD-BUGB-POLLUTED-L1SELF',
      userId: l1User.id,
      siteAgentId: l1Agent.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: l1Agent.id,
        fulfillment: { mainUnitPrice: 100, groupBuyMode: 'join', groupBuyCode: 'BUGBINT1' },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-BUGB-POLLUTED-L1SELF',
      userId: l1User.id,
      agentId: l1Agent.id,
      tenantSlug: l1Agent.slug,
      contactEmail: l1User.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      commissionAmount: 0,
      groupBuySessionId: sessStore.id,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-BUGB-POLLUTED-L1SELF',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const finL1Self = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-BUGB-POLLUTED-L1SELF',
      cards: ['BUGB-INT-C2'],
      upstreamOrderNo: 'SUP-BUGB-2',
      upstreamCostTotal: 25,
    });
    expect(finL1Self.ok).toBe(true);
    expect(
      (await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-BUGB-POLLUTED-L1SELF')))[0]
        .commissionAmount
    ).toBe(20);
    expect((await ctx.db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(40);

    // 3) 主站直属下级代理 L2 在主站 epay 参团的历史污染快照（buyer_wholesale_agent_id=l2Agent.id）-> 严禁向 L1 误派极差
    const [sessMain] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'BUGBINTM',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: l2User.id,
        leaderName: 'L2',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
      })
      .returning();
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-BUGB-POLLUTED-MAIN',
      bizType: 'order',
      bizRef: 'ORD-BUGB-POLLUTED-MAIN',
      userId: l2User.id,
      siteAgentId: 0,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        buyer_wholesale_agent_id: l2Agent.id,
        fulfillment: { mainUnitPrice: 100, groupBuyMode: 'start' },
      }),
      expiresAt: '2099-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-BUGB-POLLUTED-MAIN',
      userId: l2User.id,
      agentId: null,
      contactEmail: l2User.email,
      productId: gbProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: gbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      commissionAmount: 0,
      groupBuySessionId: sessMain.id,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-BUGB-POLLUTED-MAIN',
      channel: 'web',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const finMain = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: 'ORD-BUGB-POLLUTED-MAIN',
      cards: ['BUGB-INT-C3'],
      upstreamOrderNo: 'SUP-BUGB-3',
      upstreamCostTotal: 25,
    });
    expect(finMain.ok).toBe(true);
    expect((await ctx.db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(40);
    expect(
      await ctx.db
        .select()
        .from(commissionLedger)
        .where(eq(commissionLedger.orderNo, 'ORD-BUGB-POLLUTED-MAIN'))
    ).toHaveLength(0);
  });
});
