import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  mailOutbox,
  orderRefunds,
  orders,
  paymentIntents,
  products,
  productUpstreamBindings,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { archiveCompletedTicketReplacementLockRepo } from '../../worker/domains/account/ticket-guards.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { processOrderRefund } from '../../worker/domains/refund/refund.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 47：在途换新与历史失败退款单互斥、换新邮件重发与失效域名自愈、重复坏卡隔离及工单/概览租户边界（子域 #4）', () => {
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
      .values({ slug: 'w47-grp', name: 'Wave47 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w47-cat', name: 'Wave47 分类', sortOrder: 1 })
      .returning();
    const [warrantyProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w47-warranty-prod',
        title: 'Wave47 质保卡密商品',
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
        code: 'w47_tier',
        name: 'W47旗舰等级',
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.8,
        allowCustomDomain: 1,
        maxCustomDomains: 3,
      })
      .returning();
    const [agentUser] = await appCtx.db
      .insert(users)
      .values({
        email: 'w47-agent@example.test',
        displayName: 'W47站长',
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
      refNo: `SEED-W47-AG-${agentUser.id}`,
      note: 'Wave47 分站长初始余额',
    });
    const [agent] = await appCtx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        slug: 'w47shop',
        brandName: 'W47尊享分站',
        apiKey: 'ak_w47_shop',
        status: 'active',
      })
      .returning();

    const mainLogin = await appCtx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: agentUser.email, password: 'AgentPass123!' }),
    });
    expect(mainLogin.status).toBe(200);

    const agentLogin = await appCtx.jsonRequest<{ token: string }>(
      `http://${agent.slug}.localhost/api/auth/login`,
      {
        method: 'POST',
        body: JSON.stringify({ email: agentUser.email, password: 'AgentPass123!' }),
      }
    );
    expect(agentLogin.status).toBe(200);

    return {
      cat,
      warrantyProd,
      agentUser,
      agent,
      ownerMainAuth: { Authorization: `Bearer ${mainLogin.data.token}` },
      agentAuth: { Authorization: `Bearer ${agentLogin.data.token}` },
    };
  }

  it('1. 存在历史 failed 退款记录时，在途异步售后换新严格阻断重试退款与在线 confirm 强关工单，落定解锁后退款守恒', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const { warrantyProd } = await seedEnvAndTenant(appCtx);

    const reg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w47-refund-race@example.test', password: 'Password123!' }),
      }
    );
    expect(reg.status).toBe(200);
    const buyer = reg.data.user;

    await appCtx.db.insert(paymentIntents).values({
      intentNo: 'PI-W47-ONLINE-01',
      bizType: 'order',
      bizRef: 'ORD-W47-REFUND-RACE',
      siteAgentId: 0,
      userId: buyer.id,
      provider: 'epay',
      settlementMode: 'platform',
      paymentOwnerAgentId: 0,
      amountCny: 40,
      payAmount: 40,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'done',
      providerTradeNo: 'EPAY-W47-TRADE-01',
      expiresAt: '2099-12-31 23:59:59',
    });

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W47-REFUND-RACE',
      publicOrderNo: 'AHQ-00000000000000000000000000000471',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'epay',
      paymentIntentNo: 'PI-W47-ONLINE-01',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-REFUND-RACE', 'ORIG-EPAY-CARD-1'),
    });

    // 存在一条曾失败的历史退款记录（status = 'failed'）
    await appCtx.db.insert(orderRefunds).values({
      orderNo: 'ORD-W47-REFUND-RACE',
      operationId: 'op-w47-failed-1',
      siteAgentId: 0,
      mode: 'manual',
      route: 'original_payment',
      status: 'failed',
      provider: 'epay',
      paymentIntentNo: 'PI-W47-ONLINE-01',
      originalPayment: 'EPAY-W47-TRADE-01',
      currency: 'CNY',
      amount: 40,
      amountCny: 40,
    });

    const tkCreate = await appCtx.jsonRequest<{ id: number }>('/api/account/tickets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        order_no: 'ORD-W47-REFUND-RACE',
        category: 'after_sale',
        subject: '申请质保换新',
        content: '卡密无法登录',
      }),
    });
    expect(tkCreate.status).toBe(200);
    const tkId = tkCreate.data.id;

    // 写入在途 pending 售后换新采购单
    const [inFlightRep] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W47-REFUND-RACE-RP-${tkId}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `ORD-W47-REFUND-RACE-RP-${tkId}`,
        sourceId: 471,
        sourceName: 'W47异步源',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: tkId,
        replacementOrderNo: 'ORD-W47-REFUND-RACE',
      })
      .returning();

    // 在途换新未落定时，尝试 confirm 历史失败退款单 -> 409 硬拦截，工单保持 open，订单保持 delivered
    await expect(
      processOrderRefund(appCtx.env, 'ORD-W47-REFUND-RACE', {
        action: 'confirm',
        evidence: {
          originalPayment: 'EPAY-W47-TRADE-01',
          amount: 40,
          currency: 'CNY',
          reference: 'EPAY-REF-PROOF-W47',
        },
      })
    ).rejects.toThrow(/在途未决/);

    const [tkStillOpen] = await appCtx.db.select().from(supportTickets).where(eq(supportTickets.id, tkId));
    const [ordStillDelivered] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W47-REFUND-RACE'));
    expect(tkStillOpen?.status).toBe('open');
    expect(ordStillDelivered?.status).toBe('delivered');

    // 待在途换新单落定为 failed 后，再次执行退款核证 -> 正常完成退款并自动关闭售后工单
    await appCtx.db
      .update(upstreamOrders)
      .set({ status: 'failed', replacementTicketId: null })
      .where(eq(upstreamOrders.id, inFlightRep.id));

    const confirmed = await processOrderRefund(appCtx.env, 'ORD-W47-REFUND-RACE', {
      action: 'confirm',
      evidence: {
        originalPayment: 'EPAY-W47-TRADE-01',
        amount: 40,
        currency: 'CNY',
        reference: 'EPAY-REF-PROOF-W47',
      },
    });
    expect(confirmed.refund.status).toBe('succeeded');

    const [tkClosed] = await appCtx.db.select().from(supportTickets).where(eq(supportTickets.id, tkId));
    const [ordRefunded] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W47-REFUND-RACE'));
    expect(tkClosed?.status).toBe('closed');
    expect(ordRefunded?.status).toBe('refunded');

    await assertAllSevenFinanceChecksPass(appCtx);
  });

  it('2. 换新邮件首次 disabled 清空载荷后一键重发自愈 + 分站原查单链接域名吊销后自动切换至新活跃主域', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'console.accthub.example' });
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd, agent } = await seedEnvAndTenant(appCtx);

    // 绑定旧主域（后来被吊销）与新激活主域
    await appCtx.db.insert(tenantDomains).values([
      {
        agentId: agent.id,
        hostname: 'revoked-old.w47shop.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'revoked',
        sslStatus: 'revoked',
      },
      {
        agentId: agent.id,
        hostname: 'active-new.w47shop.example',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        sslStatus: 'active',
      },
    ]);

    await appCtx.db.insert(upstreamSources).values({
      id: 472,
      name: 'W47换新源',
      baseUrl: 'https://up472.w47.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 472,
      upstreamItemId: 'ITEM-472',
      cachedStock: 10,
      cachedCost: 12,
    });

    const subReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      'https://active-new.w47shop.example/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w47-mail-heal@example.test', password: 'Password123!' }),
      }
    );
    expect(subReg.status).toBe(200);
    const subBuyer = subReg.data.user;

    // 订单下单时曾固化旧域名 lookupUrl（当时尚未吊销），且分站发信最初处于未启用态
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W47-MAIL-HEAL',
      publicOrderNo: 'AHQ-00000000000000000000000000000472',
      userId: subBuyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: subBuyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'balance',
      status: 'delivered',
      lookupUrl: 'https://revoked-old.w47shop.example/orders',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-MAIL-HEAL', 'OLD-W47-CARD-01'),
    });

    const [tk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W47-MAIL-HEAL',
        siteAgentId: agent.id,
        userId: subBuyer.id,
        contactEmail: subBuyer.email,
        orderNo: 'ORD-W47-MAIL-HEAL',
        category: 'after_sale',
        subject: '申请换新并补发邮件',
        status: 'escalated',
        escalatedToAdmin: 1,
      })
      .returning();

    const capturedMailBodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('up472.w47.test')) {
          return Response.json({
            order_no: 'UP-W47-472-01',
            status: 'delivered',
            cards: ['FRESH-W47-CARD-99'],
            actual_cost: 12,
          });
        }
        if (url.includes('api.resend.com')) {
          capturedMailBodies.push(String(init?.body || ''));
          return Response.json({ id: 're_w47_sent_ok' });
        }
        return Response.json({ ok: true });
      })
    );

    // 2.1 分站尚未配置邮箱时触发换新：卡密交付成功，但邮件状态为 disabled 且 mail_outbox.payload 已被清空
    const replaceRes = await appCtx.jsonRequest<{ status: string; mailStatus: string }>(
      `https://console.accthub.example/api/admin/upstreams/tickets/${tk.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(replaceRes.status).toBe(200);
    expect(replaceRes.data.status).toBe('delivered');
    expect(replaceRes.data.mailStatus).toBe('disabled');
    expect(capturedMailBodies).toHaveLength(0);

    const [outboxDisabled] = await appCtx.db.select().from(mailOutbox);
    expect(outboxDisabled?.status).toBe('disabled');
    expect(outboxDisabled?.payload).toBe('');

    // 2.2 分站随后开启自有 Resend 发信，总控点击「重发换新邮件」-> 自动重建密文载荷并切换至新活跃主域投递成功
    await saveSiteMailConfig(appCtx.env, agent.id, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_name: 'W47尊享分站',
      from_email: 'notify@w47shop.example',
      api_key: 're_w47_live_key',
    });

    const retryRes = await appCtx.jsonRequest<{ mailStatus: string }>(
      `https://console.accthub.example/api/admin/upstreams/tickets/${tk.id}/retry-replacement-email`,
      {
        method: 'POST',
        headers: adminAuth,
      }
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.mailStatus).toBe('sent');
    expect(capturedMailBodies).toHaveLength(1);
    expect(capturedMailBodies[0]).toContain('FRESH-W47-CARD-99');
    expect(capturedMailBodies[0]).toContain('https://active-new.w47shop.example/orders');
    expect(capturedMailBodies[0]).not.toContain('revoked-old.w47shop.example');
    expect(capturedMailBodies[0]).not.toContain('console.accthub.example');
  });

  it('3. 上游换新回传原单已交付重复坏卡自动封存至 orphan 防虚假结单 + 精确主键摘锁防跨轮次并发误摘新锁', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd } = await seedEnvAndTenant(appCtx);

    await appCtx.db.insert(upstreamSources).values({
      id: 473,
      name: 'W47异常回声上游',
      baseUrl: 'https://echo473.w47.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 473,
      upstreamItemId: 'ITEM-473',
      cachedStock: 10,
      cachedCost: 12,
    });

    const reg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w47-dup-guard@example.test', password: 'Password123!' }),
      }
    );
    expect(reg.status).toBe(200);
    const buyer = reg.data.user;

    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W47-DUP-ECHO',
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
      deliveredPayload: await sealDeliveryPayload(
        appCtx.env,
        'ORD-W47-DUP-ECHO',
        'DEAD-CARD-ECHO-1\nGOOD-CARD-2'
      ),
    });

    const tkCreate = await appCtx.jsonRequest<{ id: number }>('/api/account/tickets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        order_no: 'ORD-W47-DUP-ECHO',
        category: 'after_sale',
        subject: '第 1 张卡密失效申请换新',
        content: 'DEAD-CARD-ECHO-1 无法使用',
      }),
    });
    expect(tkCreate.status).toBe(200);
    const tkId = tkCreate.data.id;

    // 3.1 上游异常原样返回原单已交付的坏卡 DEAD-CARD-ECHO-1 -> 自动拦截为 orphan，工单保持 open，原单载荷不被重复追加
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          order_no: 'UP-ECHO-DUP-01',
          status: 'delivered',
          cards: ['DEAD-CARD-ECHO-1'],
          actual_cost: 12,
        })
      )
    );

    const dupRes = await appCtx.jsonRequest<{ status: string; cards: string[]; errorMessage: string }>(
      `/api/admin/upstreams/tickets/${tkId}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(dupRes.status).toBe(200);
    expect(dupRes.data.status).toBe('orphan');
    expect(dupRes.data.cards).toEqual([]);
    expect(dupRes.data.errorMessage).toContain('重复');

    const [tkAfterDup] = await appCtx.db.select().from(supportTickets).where(eq(supportTickets.id, tkId));
    expect(tkAfterDup?.status).toBe('open');

    const [ordAfterDup] = await appCtx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-W47-DUP-ECHO'));
    const plainAfterDup = await readDeliveryPayload(
      appCtx.env,
      'ORD-W47-DUP-ECHO',
      ordAfterDup.deliveredPayload
    );
    expect(plainAfterDup).toBe('DEAD-CARD-ECHO-1\nGOOD-CARD-2');

    // 3.2 验证精确主键摘锁守卫：当工单已由新一轮换新（newPurchase）重新置回 resolved 时，滞后的上一轮 archive 调用不会误清空 newPurchase.replacementTicketId
    const [resolvedTk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W47-LOCK-RACE',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W47-DUP-ECHO',
        category: 'after_sale',
        subject: '多轮并发摘锁保护',
        status: 'resolved',
      })
      .returning();
    const [newPurchase] = await appCtx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `ORD-W47-DUP-ECHO-RP-${resolvedTk.id}`,
        attemptNo: 2,
        idempotencyOutTradeNo: `ORD-W47-DUP-ECHO-RP-${resolvedTk.id}-A2`,
        sourceId: 473,
        sourceName: 'W47异常回声上游',
        productId: warrantyProd.id,
        specId: 'default',
        quantity: 1,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: resolvedTk.id,
        replacementOrderNo: 'ORD-W47-DUP-ECHO',
      })
      .returning();

    await archiveCompletedTicketReplacementLockRepo(appCtx.db, resolvedTk.id, newPurchase.id - 1);
    await archiveCompletedTicketReplacementLockRepo(appCtx.db, resolvedTk.id);

    const [preserved] = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, newPurchase.id));
    expect(preserved?.replacementTicketId).toBe(resolvedTk.id);
  });

  it('4. 工单快照 null 用户/游客单越权封堵 + 会员中心 /api/account/summary 跨租户隔离 + 席位/套餐/分站私品 has_bindings 精准收敛', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { cat, warrantyProd, agentUser, agent, ownerMainAuth, agentAuth } = await seedEnvAndTenant(appCtx);
    const subHost = `http://${agent.slug}.localhost`;

    // 4.1 构造一笔注册会员订单与一笔游客订单，验证 user_id=null 脏工单与异用户/异邮箱工单均返回 order_info: null 零解密
    const vipReg = await appCtx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w47-vip@example.test', password: 'Password123!' }),
      }
    );
    expect(vipReg.status).toBe(200);

    await appCtx.db.insert(orders).values([
      {
        orderNo: 'ORD-W47-VIP-REG',
        userId: vipReg.data.user.id,
        agentId: 0,
        contactEmail: vipReg.data.user.email,
        productId: warrantyProd.id,
        productTitle: warrantyProd.title,
        quantity: 1,
        unitPrice: 40,
        totalAmount: 40,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-VIP-REG', 'VIP-REG-SECRET-777'),
      },
      {
        orderNo: 'ORD-W47-GUEST',
        userId: null,
        agentId: 0,
        contactEmail: 'real-guest@example.test',
        productId: warrantyProd.id,
        productTitle: warrantyProd.title,
        quantity: 1,
        unitPrice: 40,
        totalAmount: 40,
        paymentMethod: 'epay',
        status: 'delivered',
        deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-GUEST', 'GUEST-SECRET-888'),
      },
    ]);

    const dirtyTickets = await appCtx.db
      .insert(supportTickets)
      .values([
        {
          ticketNo: 'TK-W47-NULL-TO-REG',
          siteAgentId: 0,
          userId: null,
          contactEmail: vipReg.data.user.email,
          orderNo: 'ORD-W47-VIP-REG',
          category: 'order_issue',
          subject: 'null userId 指向注册会员订单',
          status: 'open',
        },
        {
          ticketNo: 'TK-W47-REG-TO-GUEST',
          siteAgentId: 0,
          userId: vipReg.data.user.id,
          contactEmail: 'real-guest@example.test',
          orderNo: 'ORD-W47-GUEST',
          category: 'order_issue',
          subject: '注册 userId 指向游客订单',
          status: 'open',
        },
        {
          ticketNo: 'TK-W47-WRONG-EMAIL-GUEST',
          siteAgentId: 0,
          userId: null,
          contactEmail: 'spoof-guest@example.test',
          orderNo: 'ORD-W47-GUEST',
          category: 'order_issue',
          subject: '异邮箱指向游客订单',
          status: 'open',
        },
      ])
      .returning();

    for (const dt of dirtyTickets) {
      const detail = await appCtx.jsonRequest<{ ticket: { order_info: unknown } }>(
        `/api/admin/tickets/${dt.id}`,
        { headers: adminAuth }
      );
      expect(detail.status).toBe(200);
      expect(detail.data.ticket.order_info).toBeNull();
      expect(JSON.stringify(detail.data)).not.toContain('VIP-REG-SECRET-777');
      expect(JSON.stringify(detail.data)).not.toContain('GUEST-SECRET-888');
    }

    // 4.2 分站店主在主站与自家分站分别拥有已交付订单与进行中工单：/api/account/summary 按当前站点严格隔离不串账不泄密
    const today = new Date().toISOString().slice(0, 10);
    await appCtx.db.insert(orders).values([
      {
        orderNo: 'ORD-W47-OWNER-MAIN',
        userId: agentUser.id,
        agentId: 0,
        contactEmail: agentUser.email,
        productId: warrantyProd.id,
        productTitle: '主站自购商品',
        quantity: 1,
        unitPrice: 40,
        totalAmount: 40,
        paymentMethod: 'balance',
        status: 'delivered',
        createdAt: `${today} 01:00:00`,
        deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-OWNER-MAIN', 'MAIN-OWNER-PAYLOAD'),
      },
      {
        orderNo: 'ORD-W47-OWNER-SUB',
        userId: agentUser.id,
        agentId: agent.id,
        tenantSlug: agent.slug,
        contactEmail: agentUser.email,
        productId: warrantyProd.id,
        productTitle: '分站测试自购商品',
        quantity: 1,
        unitPrice: 66,
        totalAmount: 66,
        paymentMethod: 'balance',
        status: 'delivered',
        createdAt: `${today} 02:00:00`,
        deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-OWNER-SUB', 'SUB-OWNER-PAYLOAD'),
      },
    ]);
    await appCtx.db.insert(supportTickets).values([
      {
        ticketNo: 'TK-W47-OWNER-MAIN-1',
        siteAgentId: 0,
        userId: agentUser.id,
        contactEmail: agentUser.email,
        orderNo: 'ORD-W47-OWNER-MAIN',
        category: 'after_sale',
        subject: '主站工单1',
        status: 'open',
      },
      {
        ticketNo: 'TK-W47-OWNER-MAIN-2',
        siteAgentId: 0,
        userId: agentUser.id,
        contactEmail: agentUser.email,
        orderNo: '',
        category: 'general',
        subject: '主站咨询工单2',
        status: 'open',
      },
      {
        ticketNo: 'TK-W47-OWNER-SUB-1',
        siteAgentId: agent.id,
        userId: agentUser.id,
        contactEmail: agentUser.email,
        orderNo: 'ORD-W47-OWNER-SUB',
        category: 'after_sale',
        subject: '分站工单1',
        status: 'open',
      },
    ]);

    const mainSummary = await appCtx.jsonRequest<{
      monthly_spend: number;
      total_orders: number;
      open_tickets: number;
      recent_orders: Array<{ order_no: string; delivered_payload: string }>;
    }>('/api/account/summary', { headers: ownerMainAuth });
    expect(mainSummary.status).toBe(200);
    expect(mainSummary.data.monthly_spend).toBe(40);
    expect(mainSummary.data.total_orders).toBe(1);
    expect(mainSummary.data.open_tickets).toBe(2);
    expect(mainSummary.data.recent_orders.map((o) => o.order_no)).toEqual(['ORD-W47-OWNER-MAIN']);
    expect(JSON.stringify(mainSummary.data)).not.toContain('SUB-OWNER-PAYLOAD');

    const subSummary = await appCtx.jsonRequest<{
      monthly_spend: number;
      total_orders: number;
      open_tickets: number;
      recent_orders: Array<{ order_no: string; delivered_payload: string }>;
    }>(`${subHost}/api/account/summary`, { headers: agentAuth });
    expect(subSummary.status).toBe(200);
    expect(subSummary.data.monthly_spend).toBe(66);
    expect(subSummary.data.total_orders).toBe(1);
    expect(subSummary.data.open_tickets).toBe(1);
    expect(subSummary.data.recent_orders.map((o) => o.order_no)).toEqual(['ORD-W47-OWNER-SUB']);
    expect(JSON.stringify(subSummary.data)).not.toContain('MAIN-OWNER-PAYLOAD');

    // 4.3 拼车席位商品即使存在历史绑定记录，总控工单详情 upstream_info.has_bindings 也准确返回 false
    const [seatProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w47-seat-prod',
        title: 'Wave47 席位商品',
        basePrice: 30,
        stockMode: 'seats',
        seatTotal: 5,
        deliveryType: 'auto',
        warrantyType: 'days',
        warrantyDays: 30,
        isActive: 1,
      })
      .returning();
    await appCtx.db.insert(upstreamSources).values({
      id: 474,
      name: 'W47测试源',
      baseUrl: 'https://up474.w47.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: seatProd.id,
      specId: 'default',
      sourceId: 474,
      upstreamItemId: 'ITEM-SEAT-474',
      cachedStock: 5,
      cachedCost: 10,
      isEnabled: 1,
    });
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W47-SEAT',
      userId: vipReg.data.user.id,
      agentId: 0,
      contactEmail: vipReg.data.user.email,
      productId: seatProd.id,
      productTitle: seatProd.title,
      quantity: 1,
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W47-SEAT', 'SEAT-CRED-01'),
    });
    const [seatTk] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W47-SEAT',
        siteAgentId: 0,
        userId: vipReg.data.user.id,
        contactEmail: vipReg.data.user.email,
        orderNo: 'ORD-W47-SEAT',
        category: 'after_sale',
        subject: '席位密码重置申请',
        status: 'open',
      })
      .returning();

    const seatDetail = await appCtx.jsonRequest<{
      ticket: { order_info: { upstream_info: { has_bindings: boolean } } };
    }>(`/api/admin/tickets/${seatTk.id}`, { headers: adminAuth });
    expect(seatDetail.status).toBe(200);
    expect(seatDetail.data.ticket.order_info.upstream_info.has_bindings).toBe(false);
  });
});
