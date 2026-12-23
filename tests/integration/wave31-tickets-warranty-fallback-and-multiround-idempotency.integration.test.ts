import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditLogs,
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  ticketMessages,
  upstreamOrders,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { importInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import {
  pollSingleUpstreamOrder,
  settleAsyncUpstreamCardsOutcome,
} from '../../worker/domains/upstream/upstream.poll.service';
import { sumActiveReplacementQuantityByOrderRepo } from '../../worker/domains/upstream/upstream.replacement.repo';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 31：工单售后全通道重开互斥、在途换新防关单耗资、加价卡防误吞回退与同工单多轮重开幂等自愈', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function assertAllSevenFinanceChecksPass(appCtx: TestAppContext) {
    const recon = await getFinanceReconciliation(appCtx.env, '30');
    expect(recon.integrity_checks).toHaveLength(7);
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  }

  async function seedCatalogAndTenant(appCtx: TestAppContext) {
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: 'w31-grp', name: 'Wave31 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w31-cat', name: 'Wave31 分类', sortOrder: 1 })
      .returning();
    const [warrantyProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w31-warranty-prod',
        title: 'Wave31 质保卡密商品',
        basePrice: 50,
        costPrice: 15,
        stockMode: 'cards',
        deliveryType: 'auto',
        allowCardSelection: 1,
        warrantyType: 'days',
        warrantyDays: 30,
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 50 }]),
        isActive: 1,
      })
      .returning();

    const [tier] = await appCtx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w31_tier',
        name: 'W31分站等级',
        levelRank: 1,
        minRecharge: 0,
        discountRate: 0.85,
      })
      .returning();
    const [agentUser] = await appCtx.db
      .insert(users)
      .values({
        email: 'w31-agent@example.test',
        displayName: 'W31分站长',
        passwordHash: await hashPassword('AgentPass123!'),
        role: 'agent',
        balance: 200,
      })
      .returning();
    await appCtx.db.insert(walletTransactions).values({
      userId: agentUser.id,
      type: 'recharge',
      amount: 200,
      balanceAfter: 200,
      refNo: `SEED-AG-${agentUser.id}`,
      note: 'Wave31 分站长初始余额',
    });
    const [agent] = await appCtx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        slug: 'w31shop',
        brandName: 'W31旗舰分站',
        apiKey: 'ak_w31_shop',
        status: 'active',
      })
      .returning();
    const agentLogin = await appCtx.jsonRequest<{ token: string }>(
      `http://${agent.slug}.localhost/api/auth/login`,
      {
        method: 'POST',
        body: JSON.stringify({ email: agentUser.email, password: 'AgentPass123!' }),
      }
    );
    expect(agentLogin.status).toBe(200);

    return {
      catId: cat.id,
      warrantyProd,
      agent,
      agentAuth: { Authorization: `Bearer ${agentLogin.data.token}` },
    };
  }

  async function seedBuyer(appCtx: TestAppContext, email: string, balance = 300) {
    const [buyer] = await appCtx.db
      .insert(users)
      .values({
        email,
        displayName: email.split('@')[0] || 'W31Buyer',
        passwordHash: await hashPassword('BuyerPass123!'),
        role: 'user',
        balance,
      })
      .returning();
    if (balance > 0) {
      await appCtx.db.insert(walletTransactions).values({
        userId: buyer.id,
        type: 'recharge',
        amount: balance,
        balanceAfter: balance,
        refNo: `SEED-${buyer.id}`,
        note: 'Wave31 买家初始余额',
      });
    }
    const login = await appCtx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'BuyerPass123!' }),
    });
    expect(login.status).toBe(200);
    return { buyer, buyerAuth: { Authorization: `Bearer ${login.data.token}` } };
  }

  it('1. 未交付中间态订单禁提售后、分站已升级工单补充回复保序防掉队、分站与总控全通道重开防双活跃及退款碰撞', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd, agent, agentAuth } = await seedCatalogAndTenant(appCtx);
    const { buyer, buyerAuth } = await seedBuyer(appCtx, 'w31-ticket-guard@example.test', 200);
    const subHost = `http://${agent.slug}.localhost`;
    const subBuyerReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      `${subHost}/api/auth/register`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w31-sub-buyer@example.test', password: 'BuyerPass123!' }),
      }
    );
    expect(subBuyerReg.status).toBe(200);
    const subBuyer = subBuyerReg.data.user;
    const subBuyerAuth = { Authorization: `Bearer ${subBuyerReg.data.token}` };

    // 1a. 凑团中 / 待补扣底价 / 风控审核 / 履约锁处理中订单尚未完成交付，禁止提交 after_sale 售后换新工单
    for (const preStatus of ['grouping', 'awaiting_agent_funding', 'risk_review', 'processing'] as const) {
      await appCtx.db.insert(orders).values({
        orderNo: `ORD-W31-PRE-${preStatus}`,
        userId: buyer.id,
        agentId: 0,
        contactEmail: buyer.email,
        productId: warrantyProd.id,
        productTitle: warrantyProd.title,
        unitPrice: 50,
        totalAmount: 50,
        status: preStatus,
      });
      const preRes = await appCtx.jsonRequest('/api/account/tickets', {
        method: 'POST',
        headers: buyerAuth,
        body: JSON.stringify({
          order_no: `ORD-W31-PRE-${preStatus}`,
          category: 'after_sale',
          subject: `未交付态测试 ${preStatus}`,
          content: '尚未出卡尝试提账号售后',
        }),
      });
      expect(preRes.status).toBe(400);
    }

    // 1b. 分站订单工单升级总控（escalated）后，分站长补充回复（mark_resolved=false）保持 escalated 状态不掉出总控待办队列
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W31-SUB-GUARD',
      userId: subBuyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: subBuyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W31-SUB-GUARD', 'SUB-A\nSUB-B'),
    });

    const tk1Res = await appCtx.jsonRequest<{ id: number }>(`${subHost}/api/account/tickets`, {
      method: 'POST',
      headers: subBuyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W31-SUB-GUARD',
        category: 'after_sale',
        subject: '第一轮分站售后',
        content: '第一张子卡异常',
      }),
    });
    expect(tk1Res.status).toBe(200);
    const tk1Id = tk1Res.data.id;

    const escRes = await appCtx.jsonRequest<{ status: string }>(
      `${subHost}/api/agent/tickets/${tk1Id}/escalate`,
      {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ note: '请平台总控核验主站卡密' }),
      }
    );
    expect(escRes.status).toBe(200);
    expect(escRes.data.status).toBe('escalated');

    const suppReply = await appCtx.jsonRequest<{ status: string }>(
      `${subHost}/api/agent/tickets/${tk1Id}/reply`,
      {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ content: '补充买家报错截图说明', mark_resolved: false }),
      }
    );
    expect(suppReply.status).toBe(200);
    expect(suppReply.data.status).toBe('escalated');

    // 1c. 总控将 TK-1 结单（resolved），买家合法提交第 2 轮活跃售后单 TK-2（open）
    const resolveTk1 = await appCtx.jsonRequest(`/api/admin/tickets/${tk1Id}/reply`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ content: '第一轮已为您处理完毕', status: 'resolved' }),
    });
    expect(resolveTk1.status).toBe(200);

    const tk2Res = await appCtx.jsonRequest<{ id: number }>(`${subHost}/api/account/tickets`, {
      method: 'POST',
      headers: subBuyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W31-SUB-GUARD',
        category: 'after_sale',
        subject: '第二轮分站售后',
        content: '第二张子卡也需要处理',
      }),
    });
    expect(tk2Res.status).toBe(200);
    const tk2Id = tk2Res.data.id;

    const msgsBeforeBlocked = await appCtx.db
      .select()
      .from(ticketMessages)
      .where(eq(ticketMessages.ticketId, tk1Id));

    // 此时通过总控回复、分站回复、分站升级试图将已结单 TK-1 重新拉回活跃态均必须 409 拦截且零孤儿消息
    const [adminReopenReply, agentReopenReply, agentReopenEscalate] = await Promise.all([
      appCtx.jsonRequest(`/api/admin/tickets/${tk1Id}/reply`, {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ content: '总控误回复旧工单试图复活', status: 'admin_replied' }),
      }),
      appCtx.jsonRequest(`${subHost}/api/agent/tickets/${tk1Id}/reply`, {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ content: '分站误回复旧工单试图复活', mark_resolved: false }),
      }),
      appCtx.jsonRequest(`${subHost}/api/agent/tickets/${tk1Id}/escalate`, {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ note: '分站误升级旧工单试图复活' }),
      }),
    ]);
    expect(adminReopenReply.status).toBe(409);
    expect(agentReopenReply.status).toBe(409);
    expect(agentReopenEscalate.status).toBe(409);

    const msgsAfterBlocked = await appCtx.db
      .select()
      .from(ticketMessages)
      .where(eq(ticketMessages.ticketId, tk1Id));
    expect(msgsAfterBlocked).toHaveLength(msgsBeforeBlocked.length);

    // 1d. 即使将 TK-2 也标记为 resolved（当前无活跃工单），一旦订单进入在线退款流程，分站/总控任何重开动作同样 409 拦截
    await appCtx.jsonRequest(`/api/admin/tickets/${tk2Id}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'resolved' }),
    });
    await appCtx.db.insert(orderRefunds).values({
      orderNo: 'ORD-W31-SUB-GUARD',
      operationId: crypto.randomUUID(),
      siteAgentId: agent.id,
      mode: 'manual',
      route: 'original_payment',
      status: 'manual_required',
      provider: 'alipay_f2f',
      originalPayment: 'ALI-W31-REFUND-LOCK',
      currency: 'CNY',
      amount: 100,
      amountCny: 100,
    });

    const [adminReplyDuringRefund, agentReplyDuringRefund, agentEscDuringRefund] = await Promise.all([
      appCtx.jsonRequest(`/api/admin/tickets/${tk2Id}/reply`, {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ content: '退款期间试图重开', status: 'admin_replied' }),
      }),
      appCtx.jsonRequest(`${subHost}/api/agent/tickets/${tk2Id}/reply`, {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ content: '退款期间分站试图重开', mark_resolved: false }),
      }),
      appCtx.jsonRequest(`${subHost}/api/agent/tickets/${tk2Id}/escalate`, {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ note: '退款期间分站试图升级' }),
      }),
    ]);
    expect(adminReplyDuringRefund.status).toBe(409);
    expect(agentReplyDuringRefund.status).toBe(409);
    expect(agentEscDuringRefund.status).toBe(409);
  });

  it('2. 在途异步换新防中途关单耗资攻击（买家关单 / 总控改态 / 总控回复关单全拦截）与 orphan 占额防无限扣上游', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd } = await seedCatalogAndTenant(appCtx);
    const { buyer, buyerAuth } = await seedBuyer(appCtx, 'w31-inflight-lock@example.test', 200);

    await appCtx.db.insert(upstreamSources).values({
      id: 311,
      name: 'W31异步上游源',
      baseUrl: 'https://async-up.w31.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 311,
      upstreamItemId: 'ITEM-ASYNC-311',
      cachedStock: 10,
      cachedCost: 12,
    });

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W31-INFLIGHT',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W31-INFLIGHT', 'ORIG-INFLIGHT-1'),
    });

    const tkCreate = await appCtx.jsonRequest<{ id: number }>('/api/account/tickets', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W31-INFLIGHT',
        category: 'after_sale',
        subject: '申请异步换新',
        content: '卡密失效申请质保换新',
      }),
    });
    expect(tkCreate.status).toBe(200);
    const tkId = tkCreate.data.id;

    let supplierMode: 'async' | 'sample' = 'async';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (supplierMode === 'sample') {
          return Response.json({
            order_no: 'UP-W31-SAMPLE-01',
            status: 'delivered',
            cards: ['vip.demo1@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP'],
            actual_cost: 12,
          });
        }
        return Response.json({
          order_no: 'UP-W31-ASYNC-01',
          status: 'upstream_pending',
        });
      })
    );

    const replacePending = await appCtx.jsonRequest<{ status: string }>(
      `/api/admin/upstreams/tickets/${tkId}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(replacePending.status).toBe(200);
    expect(replacePending.data.status).toBe('pending');

    // 在途异步换新未决期间，买家主动关单、总控改态关单、总控回复并关单全部返回 409，阻断“关单把回执逼入 orphan 再开新单无限耗资”攻击
    const [buyerClose, adminStatusClose, adminReplyClose] = await Promise.all([
      appCtx.jsonRequest(`/api/account/tickets/${tkId}/close`, {
        method: 'POST',
        headers: buyerAuth,
      }),
      appCtx.jsonRequest(`/api/admin/tickets/${tkId}/status`, {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ status: 'closed' }),
      }),
      appCtx.jsonRequest(`/api/admin/tickets/${tkId}/reply`, {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ content: '尝试强行关单', status: 'closed' }),
      }),
    ]);
    expect(buyerClose.status).toBe(409);
    expect(adminStatusClose.status).toBe(409);
    expect(adminReplyClose.status).toBe(409);

    // 上游异步回执到达后正常完成交付并结单，结单后允许正常关闭工单
    const [pendingPurchase] = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.replacementTicketId, tkId));
    const settled = await settleAsyncUpstreamCardsOutcome(appCtx.env, {
      upOrder: pendingPurchase,
      sourceId: 311,
      cards: ['ASYNC-DELIVERED-NEW-CARD-1'],
      upstreamOrderNo: 'UP-W31-ASYNC-01',
      actualCost: 12,
      originUrl: 'https://shop.w31.test',
    });
    expect(settled.status).toBe('succeeded');

    const closeAfterSettled = await appCtx.jsonRequest(`/api/account/tickets/${tkId}/close`, {
      method: 'POST',
      headers: buyerAuth,
    });
    expect(closeAfterSettled.status).toBe(200);

    // 2b. orphan 异常占额防刷：当单件订单（quantity=1）产生 1 笔待人工核销的 orphan 换新单时，即便另起工单也严格计入已占用额度（1/1），阻止自动无限重复扣上游
    supplierMode = 'sample';
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W31-ORPHAN-CAP',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W31-ORPHAN-CAP', 'ORIG-ORPHAN-1'),
    });
    const [tkOrphan1, tkOrphan2] = await appCtx.db
      .insert(supportTickets)
      .values([
        {
          ticketNo: 'TK-W31-ORP-1',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W31-ORPHAN-CAP',
          category: 'after_sale',
          subject: '触发样例拦截转 orphan',
          status: 'open',
        },
        {
          ticketNo: 'TK-W31-ORP-2',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W31-ORPHAN-CAP',
          category: 'after_sale',
          subject: '试图绕过 orphan 二次刷卡',
          status: 'open',
        },
      ])
      .returning();

    const orpRes = await procureAfterSaleReplacementForTicket(appCtx.env, {
      ticketId: tkOrphan1.id,
      quantity: 1,
      originUrl: 'https://shop.w31.test',
    });
    expect(orpRes.status).toBe('orphan');
    expect(await sumActiveReplacementQuantityByOrderRepo(appCtx.db, 'ORD-W31-ORPHAN-CAP')).toBe(1);

    await expect(
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkOrphan2.id,
        quantity: 1,
        originUrl: 'https://shop.w31.test',
      })
    ).rejects.toThrow(/累计换新数量已达上限/);
  });

  it('3. 库存耗尽回退边界：非法 source_id=0 防穿透、加价预选靓号卡零成本防误吞、干涸库存零废单污染与本地兜底轮询安全/超时解锁', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd } = await seedCatalogAndTenant(appCtx);
    const { buyer } = await seedBuyer(appCtx, 'w31-vip-guard@example.test', 200);

    await appCtx.db.insert(upstreamSources).values({
      id: 312,
      name: 'W31售罄主源',
      baseUrl: 'https://soldout.w31.test',
      adapterType: 'accthub_v1',
      responseMappingJson: JSON.stringify({
        not_accepted_path: 'code',
        not_accepted_values: ['OUT_OF_STOCK'],
      }),
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 312,
      upstreamItemId: 'ITEM-SOLDOUT-312',
      cachedStock: 3,
      cachedCost: 14,
    });

    // 本地库存仅放入 1 张循环卡 + 1 张加价 +88 元的 VIP 预选靓号卡（selectFee = 88）
    await importInventoryCredentials(appCtx.env, warrantyProd.id, 'default', ['LOOP-SHARED-W31'], {
      isLoop: true,
    });
    await importInventoryCredentials(
      appCtx.env,
      warrantyProd.id,
      'default',
      ['VIP靓号8888||88||VIP-PREMIUM-CREDENTIAL-8888'],
      { isLoop: false }
    );

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W31-VIP-SAFE',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W31-VIP-SAFE', 'ORIG-V1\nORIG-V2'),
    });

    const [tkVip] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W31-VIP',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W31-VIP-SAFE',
        category: 'after_sale',
        subject: '测试上游耗尽时绝不误吞加价靓号卡',
        status: 'open',
      })
      .returning();

    let upstreamCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        upstreamCalls += 1;
        return Response.json({ code: 'OUT_OF_STOCK', msg: '上游已售罄' });
      })
    );

    // 3a. source_id: 0 与负数必须被 400 严格拦截，严禁利用 JS 假值穿透到默认任意源或本地兜底
    for (const invalidSourceId of [0, -2]) {
      const badSrcRes = await appCtx.jsonRequest(
        `/api/admin/upstreams/tickets/${tkVip.id}/replace-via-upstream`,
        {
          method: 'POST',
          headers: adminAuth,
          body: JSON.stringify({ quantity: 1, source_id: invalidSourceId }),
        }
      );
      expect(badSrcRes.status).toBe(400);
    }
    expect(upstreamCalls).toBe(0);

    // 3b. 上游售罄且本地仅有循环卡与加价 +88 元靓号卡时：返回 409 报免加价非循环卡密不足，VIP 靓号卡保持 available，且本地兜底不写入废单行
    const exhaustedRes = await appCtx.jsonRequest<{ error?: { message?: string } | string }>(
      `/api/admin/upstreams/tickets/${tkVip.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(exhaustedRes.status).toBe(409);
    expect(JSON.stringify(exhaustedRes.data)).toContain('免加价非循环卡密不足');

    const localWasteRows = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.replacementOrderNo, 'ORD-W31-VIP-SAFE'), eq(upstreamOrders.sourceId, 0)));
    expect(localWasteRows).toHaveLength(0);

    const [vipCardStillAvailable] = await appCtx.db
      .select()
      .from(productCards)
      .where(and(eq(productCards.productId, warrantyProd.id), eq(productCards.selectFee, 88)));
    expect(vipCardStillAvailable.status).toBe('available');

    // 3c. 模拟本地兜底 sourceId=0 在途记录：未满 60 秒时 Cron 轮询保持 pending 不误判为“货源被删 orphan”；满 60 秒无卡密崩溃残留自动标 failed 并释放工单锁
    const [inFlightLocal] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W31-VIP-SAFE-RP-${tkVip.id}`,
        attemptNo: 2,
        idempotencyOutTradeNo: `ORD-W31-VIP-SAFE-RP-${tkVip.id}-A2`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: tkVip.id,
        replacementOrderNo: 'ORD-W31-VIP-SAFE',
      })
      .returning();

    const freshPoll = await pollSingleUpstreamOrder(appCtx.env, inFlightLocal.id);
    expect(freshPoll.status).toBe('pending');

    await appCtx.db
      .update(upstreamOrders)
      .set({ updatedAt: '2020-01-01 00:00:00' })
      .where(eq(upstreamOrders.id, inFlightLocal.id));
    const stalePoll = await pollSingleUpstreamOrder(appCtx.env, inFlightLocal.id);
    expect(stalePoll.status).toBe('failed');

    const [unlockedAfterStale] = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, inFlightLocal.id));
    expect(unlockedAfterStale.replacementTicketId).toBeNull();

    // 3d. 补入 1 张免加价标准非循环卡密后重试同一工单 -> 自动回退交付成功，且 VIP 靓号卡依旧完好未动
    await importInventoryCredentials(appCtx.env, warrantyProd.id, 'default', ['STD-ZERO-FEE-LOCAL-CARD-01'], {
      isLoop: false,
    });
    const retryOk = await appCtx.jsonRequest<{
      status: string;
      cards: string[];
      upstreamSourceName: string;
    }>(`/api/admin/upstreams/tickets/${tkVip.id}/replace-via-upstream`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ quantity: 1 }),
    });
    expect(retryOk.status).toBe(200);
    expect(retryOk.data.status).toBe('delivered');
    expect(retryOk.data.cards).toEqual(['STD-ZERO-FEE-LOCAL-CARD-01']);
    expect(retryOk.data.upstreamSourceName).toBe('本地卡密库兜底');

    const [vipCardAfterFallback] = await appCtx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, vipCardStillAvailable.id));
    expect(vipCardAfterFallback.status).toBe('available');
  });

  it('4. 同工单重开连续三轮质保换卡：同轮幂等重放、重开新周期并发双点仅单次出卡、前缀子串防吞块、待落盘 cardsJson 崩溃自愈与满额拦截', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd } = await seedCatalogAndTenant(appCtx);
    const { buyer, buyerAuth } = await seedBuyer(appCtx, 'w31-same-ticket@example.test', 300);

    await saveSiteMailConfig(appCtx.env, 0, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_email: 'noreply@w31.test',
      api_key: 're_w31_test_key',
    });

    await appCtx.db.insert(upstreamSources).values({
      id: 314,
      name: 'W31多轮供应商',
      baseUrl: 'https://multi.w31.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 314,
      upstreamItemId: 'ITEM-MULTI-314',
      cachedStock: 30,
      cachedCost: 11,
    });

    await appCtx.db.update(users).set({ balance: 150 }).where(eq(users.id, buyer.id));
    await appCtx.db.insert(walletTransactions).values({
      userId: buyer.id,
      type: 'purchase',
      amount: -150,
      balanceAfter: 150,
      refNo: 'ORD-W31-SAME_TK',
      note: '购买 Wave31 质保卡密商品 ×3',
    });
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W31-SAME_TK',
      publicOrderNo: 'AHQ-00000000000000000000000000000314',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 3,
      unitPrice: 50,
      totalAmount: 150,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W31-SAME_TK', 'ORIG-1\nORIG-2\nORIG-3'),
      warrantyType: 'full_period',
      warrantyDays: 30,
    });

    const tkCreate = await appCtx.jsonRequest<{ id: number }>('/api/account/tickets', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W31-SAME_TK',
        category: 'after_sale',
        subject: '多件订单同一工单多轮换新',
        content: '第 1 张账号异常申请换新',
      }),
    });
    expect(tkCreate.status).toBe(200);
    const sameTkId = tkCreate.data.id;

    let supplierCalls = 0;
    const issuedQueue = ['CARD-ALPHA-LONG', 'CARD-ALPHA'];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('multi.w31.test')) {
          const card = issuedQueue[supplierCalls] || `CARD-EXTRA-${supplierCalls + 1}`;
          supplierCalls += 1;
          return Response.json({
            order_no: `UP-MULTI-${supplierCalls}`,
            status: 'delivered',
            cards: [card],
            actual_cost: 11,
          });
        }
        return Response.json({ id: 'mail-ok-w31' });
      })
    );

    // 4a. 第 1 轮换卡（出卡 CARD-ALPHA-LONG），工单自动变为 resolved；未重开时重复点击幂等返回第 1 轮卡密且零额外上游调用
    const r1 = await appCtx.jsonRequest<{ status: string; cards: string[] }>(
      `/api/admin/upstreams/tickets/${sameTkId}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r1.status).toBe(200);
    expect(r1.data.status).toBe('delivered');
    expect(r1.data.cards).toEqual(['CARD-ALPHA-LONG']);
    expect(supplierCalls).toBe(1);

    const r1Replay = await appCtx.jsonRequest<{ status: string; cards: string[] }>(
      `/api/admin/upstreams/tickets/${sameTkId}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r1Replay.status).toBe(200);
    expect(r1Replay.data.cards).toEqual(['CARD-ALPHA-LONG']);
    expect(supplierCalls).toBe(1);

    // 4b. 买家在同一张工单追加回复报告第 2 张卡失效 -> 工单重开为 open，同时后台详情与邮件补发仍能回溯上一轮已完成邮件状态
    const buyerReopen1 = await appCtx.jsonRequest(`/api/account/tickets/${sameTkId}/reply`, {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({ content: '第 2 张子卡今天也无法登录了，请继续换第 2 张' }),
    });
    expect(buyerReopen1.status).toBe(200);

    const detailAfterReopen = await appCtx.jsonRequest<{ replacementMailStatus: string | null }>(
      `/api/admin/tickets/${sameTkId}`,
      { headers: adminAuth }
    );
    expect(detailAfterReopen.status).toBe(200);
    expect(detailAfterReopen.data.replacementMailStatus).toBe('sent');

    // 对重开后的同一工单并发发起 4 次换新请求：仅发起 1 次新的上游采购（出卡 CARD-ALPHA，恰为第 1 轮的前缀子串），4 个并发响应幂等一致且交付块零吞没
    const concR2 = await Promise.all(
      Array.from({ length: 4 }, () =>
        procureAfterSaleReplacementForTicket(appCtx.env, {
          ticketId: sameTkId,
          quantity: 1,
          originUrl: 'https://shop.w31.test',
        })
      )
    );
    expect(supplierCalls).toBe(2);
    const deliveredInBatch = concR2.filter((r) => r.status === 'delivered');
    const pendingInBatch = concR2.filter((r) => r.status === 'pending');
    expect(deliveredInBatch).toHaveLength(1);
    expect(deliveredInBatch[0]?.cards).toEqual(['CARD-ALPHA']);
    expect(pendingInBatch).toHaveLength(3);

    const r2Replay = await procureAfterSaleReplacementForTicket(appCtx.env, {
      ticketId: sameTkId,
      quantity: 1,
      originUrl: 'https://shop.w31.test',
    });
    expect(r2Replay.status).toBe('delivered');
    expect(r2Replay.cards).toEqual(['CARD-ALPHA']);
    expect(supplierCalls).toBe(2);

    // 4c. 第 3 轮：买家再次追加回复重开工单；模拟进程在密封落盘 pending cardsJson 后崩溃中断，再次调用 replace-via-upstream 零上游重采直接自愈交付
    const buyerReopen2 = await appCtx.jsonRequest(`/api/account/tickets/${sameTkId}/reply`, {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({ content: '第 3 张子卡也需要质保换新' }),
    });
    expect(buyerReopen2.status).toBe(200);

    const [pendingSaved] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W31-SAME_TK-RP-${sameTkId}`,
        attemptNo: 3,
        idempotencyOutTradeNo: `ORD-W31-SAME_TK-RP-${sameTkId}-A3`,
        sourceId: 314,
        sourceName: 'W31多轮供应商',
        productId: warrantyProd.id,
        specId: 'default',
        upstreamItemId: 'ITEM-MULTI-314',
        quantity: 1,
        upstreamOrderNo: 'UP-MULTI-SAVED-3',
        upstreamCost: 11,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: sameTkId,
        replacementOrderNo: 'ORD-W31-SAME_TK',
      })
      .returning();
    await appCtx.db
      .update(upstreamOrders)
      .set({
        cardsJson: await encryptSecret(
          appCtx.env,
          JSON.stringify(['CARD-GAMMA-HEALED']),
          `upstream-cards:${pendingSaved.id}`
        ),
      })
      .where(eq(upstreamOrders.id, pendingSaved.id));

    const r3Healed = await appCtx.jsonRequest<{ status: string; cards: string[] }>(
      `/api/admin/upstreams/tickets/${sameTkId}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r3Healed.status).toBe(200);
    expect(r3Healed.data.status).toBe('delivered');
    expect(r3Healed.data.cards).toEqual(['CARD-GAMMA-HEALED']);
    expect(supplierCalls).toBe(2);

    const healAudits = await appCtx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'ticket.after_sale_replace'));
    expect(healAudits).toHaveLength(2);

    // 验证原订单交付内容完整保留原 3 张 + 3 轮换新块（含前缀子串块 CARD-ALPHA 与 CARD-ALPHA-LONG 共存）
    const [finalOrder] = await appCtx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-W31-SAME_TK'));
    expect(finalOrder.upstreamCostTotal).toBe(33);
    const finalPayload = await readDeliveryPayload(
      appCtx.env,
      'ORD-W31-SAME_TK',
      finalOrder.deliveredPayload
    );
    const payloadLines = finalPayload.split(/\r?\n/).map((s) => s.trim());
    expect(payloadLines).toContain('CARD-ALPHA-LONG');
    expect(payloadLines).toContain('CARD-ALPHA');
    expect(payloadLines).toContain('CARD-GAMMA-HEALED');

    // 4d. 累计已换满 3/3 件后，若买家第 4 次回复重开工单，后台再次触发换新必须精准拦截返回 409（而非重放历史旧卡欺骗客服）
    const buyerReopen3 = await appCtx.jsonRequest(`/api/account/tickets/${sameTkId}/reply`, {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({ content: '尝试超额申请第 4 张换新' }),
    });
    expect(buyerReopen3.status).toBe(200);

    const r4Cap = await appCtx.jsonRequest(`/api/admin/upstreams/tickets/${sameTkId}/replace-via-upstream`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ quantity: 1 }),
    });
    expect(r4Cap.status).toBe(409);
    expect(supplierCalls).toBe(2);

    await assertAllSevenFinanceChecksPass(appCtx);
  });
});
