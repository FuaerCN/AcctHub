import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { importInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.poll.service';
import { claimReplacementOrderRepo } from '../../worker/domains/upstream/upstream.replacement.repo';
import { deliverReplacementPurchase } from '../../worker/domains/upstream/upstream.replacement.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 39：工单售后在途换新禁提前结单、本地兜底崩溃回库防双花、跨租户订单快照隔离与分站换卡邮件反溯源（子域 #4）', () => {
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

  async function seedEnvAndTenant(appCtx: TestAppContext) {
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: 'w39-grp', name: 'Wave39 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w39-cat', name: 'Wave39 分类', sortOrder: 1 })
      .returning();
    const [warrantyProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w39-warranty-prod',
        title: 'Wave39 质保卡密商品',
        basePrice: 40,
        costPrice: 12,
        stockMode: 'cards',
        deliveryType: 'auto',
        warrantyType: 'days',
        warrantyDays: 30,
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 40 }]),
        isActive: 1,
      })
      .returning();

    const [tier] = await appCtx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w39_tier',
        name: 'W39旗舰等级',
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.8,
        allowCustomDomain: 1,
        maxCustomDomains: 2,
      })
      .returning();
    const [agentUser] = await appCtx.db
      .insert(users)
      .values({
        email: 'w39-agent@example.test',
        displayName: 'W39站长',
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
      note: 'Wave39 分站长初始余额',
    });
    const [agent] = await appCtx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        slug: 'w39shop',
        brandName: 'W39尊享分站',
        apiKey: 'ak_w39_shop',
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
      warrantyProd,
      agent,
      agentAuth: { Authorization: `Bearer ${agentLogin.data.token}` },
    };
  }

  it('1. 在途异步换新全角色禁提前 resolved/closed 防第二工单穿透 + claimReplacementOrderRepo 单语句校验工单活跃态', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd, agent, agentAuth } = await seedEnvAndTenant(appCtx);
    const subHost = `http://${agent.slug}.localhost`;

    const subReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      `${subHost}/api/auth/register`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w39-sub-buyer@example.test', password: 'Password123!' }),
      }
    );
    expect(subReg.status).toBe(200);
    const subBuyer = subReg.data.user;
    const subBuyerAuth = { Authorization: `Bearer ${subReg.data.token}` };

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W39-INFLIGHT',
      userId: subBuyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: subBuyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 2,
      unitPrice: 40,
      totalAmount: 80,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W39-INFLIGHT', 'ORIG-1\nORIG-2'),
    });

    const tkCreate = await appCtx.jsonRequest<{ id: number }>(`${subHost}/api/account/tickets`, {
      method: 'POST',
      headers: subBuyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W39-INFLIGHT',
        category: 'after_sale',
        subject: '在途换新防提前结单穿透',
        content: '第 1 张卡密需要换新',
      }),
    });
    expect(tkCreate.status).toBe(200);
    const tkId = tkCreate.data.id;

    // 写入在途 pending 换新采购单
    await appCtx.db.insert(upstreamOrders).values({
      localOrderNo: `ORD-W39-INFLIGHT-RP-${tkId}`,
      attemptNo: 1,
      idempotencyOutTradeNo: `ORD-W39-INFLIGHT-RP-${tkId}`,
      sourceId: 391,
      sourceName: 'W39异步源',
      productId: warrantyProd.id,
      specId: 'default',
      quantity: 1,
      status: 'pending',
      purpose: 'after_sale_replace',
      replacementTicketId: tkId,
      replacementOrderNo: 'ORD-W39-INFLIGHT',
    });

    // 1.1 分站长尝试 mark_resolved: true 提前结单 -> 409 拦截；普通补充回复（mark_resolved: false）正常放行
    const agentPrematureResolve = await appCtx.jsonRequest<{ error?: string }>(
      `${subHost}/api/agent/tickets/${tkId}/reply`,
      {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ content: '尝试在途提前标记已解决', mark_resolved: true }),
      }
    );
    expect(agentPrematureResolve.status).toBe(409);

    const agentNormalReply = await appCtx.jsonRequest(`${subHost}/api/agent/tickets/${tkId}/reply`, {
      method: 'POST',
      headers: agentAuth,
      body: JSON.stringify({ content: '正在等待上游换新回执', mark_resolved: false }),
    });
    expect(agentNormalReply.status).toBe(200);

    // 1.2 平台总控尝试通过 reply(status='resolved') 或 PUT /status('resolved') 提前结单 -> 均 409 拦截
    const adminReplyResolve = await appCtx.jsonRequest(`/api/admin/tickets/${tkId}/reply`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ content: '尝试在途结单', status: 'resolved' }),
    });
    expect(adminReplyResolve.status).toBe(409);

    const adminPutResolve = await appCtx.jsonRequest(`/api/admin/tickets/${tkId}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(adminPutResolve.status).toBe(409);

    // 1.3 买家尝试在在途换新期间为同一订单再开第 2 张售后工单 -> 409 拦截
    const dupTicket = await appCtx.jsonRequest(`${subHost}/api/account/tickets`, {
      method: 'POST',
      headers: subBuyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W39-INFLIGHT',
        category: 'after_sale',
        subject: '尝试绕过在途换新开第二单',
        content: '再开一张',
      }),
    });
    expect(dupTicket.status).toBe(409);

    // 1.4 验证 claimReplacementOrderRepo 单语句写锁：若工单已处于 closed / resolved，直接返回 null 不会插入采购槽位
    const [closedTk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W39-CLOSED-RACE',
        siteAgentId: agent.id,
        userId: subBuyer.id,
        contactEmail: subBuyer.email,
        orderNo: 'ORD-W39-INFLIGHT',
        category: 'after_sale',
        subject: '并发已关闭工单',
        status: 'closed',
      })
      .returning();
    const closedClaim = await claimReplacementOrderRepo(
      appCtx.db,
      {
        localOrderNo: `ORD-W39-INFLIGHT-RP-${closedTk.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `ORD-W39-INFLIGHT-RP-${closedTk.id}`,
        sourceId: 391,
        sourceName: 'W39异步源',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: closedTk.id,
        replacementOrderNo: 'ORD-W39-INFLIGHT',
      },
      2
    );
    expect(closedClaim).toBeNull();
  });

  it('2. 本地卡密兜底（sourceId=0）超时崩溃自动回库已认领卡密 + 中止回退清空 cardsJson 彻底阻断二次自愈双花', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const { warrantyProd } = await seedEnvAndTenant(appCtx);

    const reg = await appCtx.jsonRequest<{ user: { id: number; email: string } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w39-local-safe@example.test', password: 'Password123!' }),
    });
    expect(reg.status).toBe(200);
    const buyer = reg.data.user;

    // 导入 1 张原始已售卡 + 2 张可用本地免加价非循环卡
    await importInventoryCredentials(
      appCtx.env,
      warrantyProd.id,
      'default',
      ['W39-ORIG-SOLD-CARD', 'W39-LOCAL-REPL-1', 'W39-LOCAL-REPL-2'],
      { isLoop: false }
    );
    const allCards = await appCtx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, warrantyProd.id));
    expect(allCards).toHaveLength(3);
    const [origCard, replCard1, replCard2] = allCards;

    await appCtx.db
      .update(productCards)
      .set({ status: 'sold', orderNo: 'ORD-W39-LOCAL' })
      .where(eq(productCards.id, origCard.id));

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W39-LOCAL',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 2,
      unitPrice: 40,
      totalAmount: 80,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W39-LOCAL', 'W39-ORIG-SOLD-CARD'),
    });

    const [tk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W39-LOCAL',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W39-LOCAL',
        category: 'after_sale',
        subject: '本地兜底崩溃与中止安全测试',
        status: 'open',
      })
      .returning();

    // 2.1 模拟本地兜底认领了 replCard1 后在写盘交付前 Worker 崩溃（距今 > 60 秒）
    await appCtx.db
      .update(productCards)
      .set({ status: 'sold', orderNo: 'ORD-W39-LOCAL' })
      .where(eq(productCards.id, replCard1.id));
    const [crashedLocal] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W39-LOCAL-RP-${tk.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `ORD-W39-LOCAL-RP-${tk.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: tk.id,
        replacementOrderNo: 'ORD-W39-LOCAL',
        rawResponseJson: JSON.stringify({ local_card_ids: [replCard1.id] }),
        updatedAt: '2020-01-01 00:00:00',
      })
      .returning();

    const pollRes = await pollSingleUpstreamOrder(appCtx.env, crashedLocal.id);
    expect(pollRes.status).toBe('failed');

    // replCard1 必须精准回库为 available，而原单初始已售 origCard 依然保持 sold！
    const [origAfterCrash] = await appCtx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, origCard.id));
    const [repl1AfterCrash] = await appCtx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, replCard1.id));
    expect(origAfterCrash.status).toBe('sold');
    expect(origAfterCrash.orderNo).toBe('ORD-W39-LOCAL');
    expect(repl1AfterCrash.status).toBe('available');
    expect(repl1AfterCrash.orderNo).toBeNull();

    // 2.2 模拟本地兜底在 deliverReplacementPurchase 期间遭遇工单关闭中止：释放 replCard2、清空 cardsJson、释放工单锁且重开后不误自愈双花
    await appCtx.db
      .update(productCards)
      .set({ status: 'sold', orderNo: 'ORD-W39-LOCAL' })
      .where(eq(productCards.id, replCard2.id));
    await appCtx.db.update(supportTickets).set({ status: 'closed' }).where(eq(supportTickets.id, tk.id));

    const [abortedLocal] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W39-LOCAL-RP-${tk.id}`,
        attemptNo: 2,
        idempotencyOutTradeNo: `ORD-W39-LOCAL-RP-${tk.id}-A2`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: tk.id,
        replacementOrderNo: 'ORD-W39-LOCAL',
        rawResponseJson: JSON.stringify({ local_card_ids: [replCard2.id] }),
      })
      .returning();

    const abortOutcome = await deliverReplacementPurchase(
      appCtx.env,
      abortedLocal,
      ['W39-LOCAL-REPL-2'],
      `LOCAL-RP-${tk.id}-A2`,
      0,
      'http://localhost'
    );
    expect(abortOutcome).toBe('orphan');

    const [repl2AfterAbort] = await appCtx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, replCard2.id));
    expect(repl2AfterAbort.status).toBe('available');
    expect(repl2AfterAbort.orderNo).toBeNull();

    const [abortedRowAfter] = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, abortedLocal.id));
    expect(abortedRowAfter.status).toBe('failed');
    expect(abortedRowAfter.cardsJson).toBe('[]');
    expect(abortedRowAfter.replacementTicketId).toBeNull();
  });

  it('3. 工单详情挂载订单快照（attachOrderInfoToTickets）严格核验租户与用户双重归属，零跨租户/跨用户凭证泄漏', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd, agent, agentAuth } = await seedEnvAndTenant(appCtx);
    const subHost = `http://${agent.slug}.localhost`;

    const mainReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w39-main-owner@example.test', password: 'Password123!' }),
      }
    );
    const subReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      `${subHost}/api/auth/register`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w39-sub-intruder@example.test', password: 'Password123!' }),
      }
    );
    expect(mainReg.status).toBe(200);
    expect(subReg.status).toBe(200);

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W39-MAIN-SECRET',
      userId: mainReg.data.user.id,
      agentId: 0,
      contactEmail: mainReg.data.user.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(
        appCtx.env,
        'ORD-W39-MAIN-SECRET',
        'TOP-SECRET-MAIN-CARD-999'
      ),
    });

    // 3.1 分站会员尝试创建普通订单咨询工单（category='order_issue'）关联主站订单号 -> 404 拦截
    const spoofUsage = await appCtx.jsonRequest(`${subHost}/api/account/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subReg.data.token}` },
      body: JSON.stringify({
        order_no: 'ORD-W39-MAIN-SECRET',
        category: 'order_issue',
        subject: '尝试跨站探测订单',
        content: '咨询使用方式',
      }),
    });
    expect(spoofUsage.status).toBe(404);

    // 3.2 即使数据库中存在脏数据工单（分站工单指向主站 order_no），会员端、分站端、总控端读取工单详情均返回 order_info: null，不会解密主站卡密
    const [dirtyTicket] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W39-DIRTY-CROSS',
        siteAgentId: agent.id,
        userId: subReg.data.user.id,
        contactEmail: subReg.data.user.email,
        orderNo: 'ORD-W39-MAIN-SECRET',
        category: 'order_issue',
        subject: '历史跨站脏数据工单',
        status: 'open',
      })
      .returning();

    const memberDetail = await appCtx.jsonRequest<{ ticket: { order_info: unknown } }>(
      `${subHost}/api/account/tickets/${dirtyTicket.id}`,
      { headers: { Authorization: `Bearer ${subReg.data.token}` } }
    );
    expect(memberDetail.status).toBe(200);
    expect(memberDetail.data.ticket.order_info).toBeNull();
    expect(JSON.stringify(memberDetail.data)).not.toContain('TOP-SECRET-MAIN-CARD-999');

    const agentDetail = await appCtx.jsonRequest<{ ticket: { order_info: unknown } }>(
      `${subHost}/api/agent/tickets/${dirtyTicket.id}`,
      { headers: agentAuth }
    );
    expect(agentDetail.status).toBe(200);
    expect(agentDetail.data.ticket.order_info).toBeNull();
    expect(JSON.stringify(agentDetail.data)).not.toContain('TOP-SECRET-MAIN-CARD-999');

    const adminDetail = await appCtx.jsonRequest<{ ticket: { order_info: unknown } }>(
      `/api/admin/tickets/${dirtyTicket.id}`,
      { headers: adminAuth }
    );
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.data.ticket.order_info).toBeNull();
  });

  it('4. 平台总控后台跨站触发分站订单质保换新：换新通知邮件查单链接严格绑定分站自定义主域（零泄露主站域名）且 7 项对账全绿', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main-console.accthub.example' });
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd, agent } = await seedEnvAndTenant(appCtx);

    // 为分站绑定已激活的独立主域名 vip.w39shop.example 并开启分站自有发信渠道
    await appCtx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'vip.w39shop.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      sslStatus: 'active',
    });
    await saveSiteMailConfig(appCtx.env, agent.id, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_name: 'W39尊享分站',
      from_email: 'service@w39shop.example',
      api_key: 're_w39_sub_key',
    });

    await appCtx.db.insert(upstreamSources).values({
      id: 394,
      name: 'W39质保上游源',
      baseUrl: 'https://up394.w39.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 394,
      upstreamItemId: 'ITEM-394',
      cachedStock: 10,
      cachedCost: 12,
    });

    const subReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      'https://vip.w39shop.example/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w39-vip-buyer@example.test', password: 'Password123!' }),
      }
    );
    expect(subReg.status).toBe(200);
    const subBuyer = subReg.data.user;

    const [buyerRow] = await appCtx.db.select().from(users).where(eq(users.id, subBuyer.id));
    const initBal = Number(buyerRow?.balance ?? 0);
    await appCtx.db
      .update(users)
      .set({ balance: initBal + 50 })
      .where(eq(users.id, subBuyer.id));
    await appCtx.db.insert(walletTransactions).values([
      {
        userId: subBuyer.id,
        type: 'recharge',
        amount: 90,
        balanceAfter: initBal + 90,
        refNo: 'SEED-W39-SUB-BUYER',
        note: '充值',
      },
      {
        userId: subBuyer.id,
        type: 'purchase',
        amount: -40,
        balanceAfter: initBal + 50,
        refNo: 'ORD-W39-WHITELABEL',
        note: '购买质保商品',
      },
    ]);

    // 故意令 lookupUrl 为空以同时覆盖历史无 lookupUrl 分站订单回退解析分站主域分支
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W39-WHITELABEL',
      publicOrderNo: 'AHQ-00000000000000000000000000000394',
      userId: subBuyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: subBuyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      lookupUrl: null,
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W39-WHITELABEL', 'OLD-SUB-CARD-01'),
      warrantyType: 'days',
      warrantyDays: 30,
    });

    const [tk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W39-WHITELABEL',
        siteAgentId: agent.id,
        userId: subBuyer.id,
        contactEmail: subBuyer.email,
        orderNo: 'ORD-W39-WHITELABEL',
        category: 'after_sale',
        subject: '分站升级总控质保换新',
        status: 'escalated',
        escalatedToAdmin: 1,
      })
      .returning();

    const capturedMailBodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('up394.w39.test')) {
          return Response.json({
            order_no: 'UP-W39-394-01',
            status: 'delivered',
            cards: ['NEW-WHITELABEL-CARD-01'],
            actual_cost: 12,
          });
        }
        if (url.includes('api.resend.com')) {
          capturedMailBodies.push(String(init?.body || ''));
          return Response.json({ id: 're_msg_w39_ok' });
        }
        return Response.json({ ok: true });
      })
    );

    // 平台超级管理员从主站控制台域名 https://main-console.accthub.example 触发分站工单换新
    const replaceRes = await appCtx.jsonRequest<{ status: string; cards: string[]; mailStatus: string }>(
      `https://main-console.accthub.example/api/admin/upstreams/tickets/${tk.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(replaceRes.status).toBe(200);
    expect(replaceRes.data.status).toBe('delivered');
    expect(replaceRes.data.cards).toEqual(['NEW-WHITELABEL-CARD-01']);
    expect(replaceRes.data.mailStatus).toBe('sent');

    // 验证发给分站买家的邮件查单链接严格指向分站独立主域 https://vip.w39shop.example/orders，零泄露主站控制台域名！
    expect(capturedMailBodies).toHaveLength(1);
    expect(capturedMailBodies[0]).toContain('https://vip.w39shop.example/orders');
    expect(capturedMailBodies[0]).not.toContain('main-console.accthub.example');

    const [updatedOrder] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W39-WHITELABEL'));
    const plain = await readDeliveryPayload(appCtx.env, 'ORD-W39-WHITELABEL', updatedOrder.deliveredPayload);
    expect(plain).toContain('OLD-SUB-CARD-01');
    expect(plain).toContain('NEW-WHITELABEL-CARD-01');

    await assertAllSevenFinanceChecksPass(appCtx);
  });
});
