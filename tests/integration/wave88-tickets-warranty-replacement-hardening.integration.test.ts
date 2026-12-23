import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  productCards,
  products,
  supportTickets,
  upstreamOrders,
  users,
} from '../../worker/db/schema/index';
import { replyAdminTicketRepo } from '../../worker/domains/admin/admin.ops.repo';
import { resendAdminOrderEmail } from '../../worker/domains/admin/admin.support.service';
import type { ActiveAgentContext } from '../../worker/domains/agent/agent.guard';
import { escalateAgentTicketRepo, replyAgentTicketRepo } from '../../worker/domains/agent/agent.ops.repo';
import { resendAgentOrderEmail } from '../../worker/domains/agent/agent.ops.service';
import { mapAgentRow, mapAuthUserRow } from '../../worker/domains/auth/auth.repo';
import { detachFailedReplacementTicketLockRepo } from '../../worker/domains/upstream/upstream.replacement.repo';
import {
  deliverReplacementPurchase,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import { claimLocalReplacementCardAtomicRepo } from '../../worker/domains/upstream/upstream.replacement-local.repo';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  sealDeliveryPayload,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 88：工单售后与自动质保换卡 CAS 精准隔离、退款互斥、本地换卡零泄漏与邮件状态闭环', () => {
  let ctx: TestAppContext;
  let buyerUser: ReturnType<typeof mapAuthUserRow>;
  let agentCtx: ActiveAgentContext;
  let agentId: number;
  let productId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [uBuyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w88-buyer@example.test',
        passwordHash: 'hash_w88_buyer',
        displayName: 'Wave88 Buyer',
        role: 'user',
        balance: 500,
      })
      .returning();
    buyerUser = mapAuthUserRow(uBuyer);

    const [uAgent] = await ctx.db
      .insert(users)
      .values({
        email: 'w88-agent@example.test',
        passwordHash: 'hash_w88_agent',
        displayName: 'Wave88 Agent',
        role: 'agent',
        balance: 0,
      })
      .returning();

    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: uAgent.id,
        slug: 'w88shop',
        brandName: 'Wave88 Shop',
        apiKey: 'ak_w88_1',
        status: 'active',
      })
      .returning();
    agentId = a1.id;
    agentCtx = {
      user: mapAuthUserRow(uAgent),
      agent: mapAgentRow(a1),
      agentRow: a1,
      tier: null,
      tenant: {
        isSubAgent: true,
        agentId: a1.id,
        ownerUserId: uAgent.id,
        slug: a1.slug,
        brandName: a1.brandName,
        brandTagline: null,
        supportLabel: null,
        supportUrl: null,
        supportNote: null,
        announcementBanner: null,
        markupPercent: 0,
        commissionRate: 0,
        resolvedVia: 'custom_domain',
      },
    };

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w88-grp', name: 'Wave88 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });

    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w88-cat', name: 'Wave88 Cat', sortOrder: 1 })
      .returning({ id: categories.id });

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w88-prod',
        title: 'Wave88 Test Product',
        basePrice: 100,
        stockMode: 'cards',
        warrantyType: 'days',
        warrantyDays: 30,
        isActive: 1,
      })
      .returning({ id: products.id });
    productId = prod.id;
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('1. deliverReplacementPurchase 在 CAS 失败重查时严格按 row.id 判定，不被同工单新成功采购单误判为 succeeded', async () => {
    const orderNo = 'ORD-W88-CAS-001';
    const sealedOriginal = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-001');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W88-CAS-001',
      userId: buyerUser.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 2,
      unitPrice: 100,
      totalAmount: 200,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealedOriginal,
      warrantyType: 'days',
      warrantyDays: 30,
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W88-CAS-001',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: 'CAS isolation test',
        status: 'open',
      })
      .returning();

    // 旧换新单已失败解锁，新换新单已成功占用工单槽位
    const [oldRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId,
        specId: 'default',
        quantity: 1,
        upstreamCost: 0,
        status: 'failed',
        purpose: 'after_sale_replace',
        replacementTicketId: null,
        replacementOrderNo: orderNo,
      })
      .returning();

    const sealedNewCards = await encryptSecret(
      ctx.env,
      JSON.stringify(['NEW-SUCCEEDED-CARD']),
      'upstream-cards:new'
    );
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: `${orderNo}-RP-${ticket.id}`,
      attemptNo: 2,
      idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}-A2`,
      sourceId: 0,
      sourceName: '本地卡密库兜底',
      productId,
      specId: 'default',
      quantity: 1,
      upstreamCost: 0,
      status: 'succeeded',
      purpose: 'after_sale_replace',
      replacementTicketId: ticket.id,
      replacementOrderNo: orderNo,
      cardsJson: sealedNewCards,
    });

    // 使用旧单的陈旧 pending 快照发起交付：CAS 会失败，按 row.id 重查发现自身已 failed，应返回 orphan 而非误借新单的 succeeded
    const outcome = await deliverReplacementPurchase(
      ctx.env,
      { ...oldRow, status: 'pending', replacementTicketId: ticket.id },
      ['STALE-CARD-SHOULD-NOT-DELIVER'],
      'LOCAL-OLD-1',
      0,
      'https://shop.example.test'
    );
    expect(outcome).toBe('orphan');

    const [orderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    const plainAfter = await readDeliveryPayload(ctx.env, orderNo, orderAfter.deliveredPayload);
    expect(plainAfter).toBe('ORIG-CARD-001');
  });

  it('2. sendReplacementMail 无公开查单号时持久化 disabled 终止轮询空转，空换新凭证则拒绝发空邮件', async () => {
    const orderNo1 = 'ORD-W88-NOPUB-001';
    const sealed1 = await sealDeliveryPayload(ctx.env, orderNo1, 'ORIG-1');
    await ctx.db.insert(orders).values({
      orderNo: orderNo1,
      publicOrderNo: null,
      userId: buyerUser.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealed1,
    });
    const [t1] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W88-NOPUB-001',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo: orderNo1,
        category: 'after_sale',
        subject: 'No public order no',
        status: 'resolved',
      })
      .returning();
    const [p1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo1}-RP-${t1.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo1}-RP-${t1.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId,
        specId: 'default',
        quantity: 1,
        upstreamCost: 0,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: t1.id,
        replacementOrderNo: orderNo1,
        replacementMailStatus: 'pending',
      })
      .returning();

    const res1 = await sendReplacementMail(ctx.env, t1.id, 'https://shop.example.test');
    expect(res1.mailStatus).toBe('disabled');
    const [p1After] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, p1.id));
    expect(p1After.replacementMailStatus).toBe('disabled');

    // 空换新凭证不得发出空白邮件
    const orderNo2 = 'ORD-W88-EMPTY-002';
    const sealed2 = await sealDeliveryPayload(ctx.env, orderNo2, 'ORIG-2');
    await ctx.db.insert(orders).values({
      orderNo: orderNo2,
      publicOrderNo: 'PUB-W88-EMPTY-002',
      userId: buyerUser.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealed2,
    });
    const [t2] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W88-EMPTY-002',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo: orderNo2,
        category: 'after_sale',
        subject: 'Empty replacement cards',
        status: 'resolved',
      })
      .returning();
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: `${orderNo2}-RP-${t2.id}`,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo2}-RP-${t2.id}`,
      sourceId: 0,
      sourceName: '本地卡密库兜底',
      productId,
      specId: 'default',
      quantity: 1,
      upstreamCost: 0,
      status: 'succeeded',
      purpose: 'after_sale_replace',
      replacementTicketId: t2.id,
      replacementOrderNo: orderNo2,
      replacementMailStatus: 'pending',
      cardsJson: '[]',
    });

    await expect(sendReplacementMail(ctx.env, t2.id, 'https://shop.example.test')).rejects.toThrow(
      '换新凭证内容不可用'
    );
  });

  it('3. 本地换卡原子认领严防跨规格误领与在途退款抢领', async () => {
    const orderNo = 'ORD-W88-LOCAL-001';
    const sealed = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-LOCAL');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W88-LOCAL-001',
      userId: buyerUser.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealed,
    });
    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W88-LOCAL-001',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: 'Local claim guard',
        status: 'open',
      })
      .returning();
    const [purchase] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId,
        specId: 'default',
        quantity: 1,
        upstreamCost: 0,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const wrongSpecCardContent = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'WRONG-SPEC-CARD'
    );
    const [wrongSpecCard] = await ctx.db
      .insert(productCards)
      .values({
        ownerAgentId: 0,
        productId,
        specId: 'vip-other',
        cardContent: wrongSpecCardContent,
        status: 'available',
        isLoop: 0,
        selectFee: 0,
      })
      .returning();

    const claimedWrong = await claimLocalReplacementCardAtomicRepo(
      ctx.db,
      wrongSpecCard.id,
      orderNo,
      purchase.id
    );
    expect(claimedWrong).toBe(false);

    const rightSpecCardContent = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'RIGHT-SPEC-CARD'
    );
    const [rightSpecCard] = await ctx.db
      .insert(productCards)
      .values({
        ownerAgentId: 0,
        productId,
        specId: 'default',
        cardContent: rightSpecCardContent,
        status: 'available',
        isLoop: 0,
        selectFee: 0,
      })
      .returning();

    // 插入在途退款记录后，同规格本地卡也必须被立即拦截
    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'op-w88-refund-1',
      siteAgentId: 0,
      mode: 'manual',
      route: 'wallet',
      status: 'ready',
      provider: 'wallet',
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 100,
      amountCny: 100,
    });

    const claimedDuringRefund = await claimLocalReplacementCardAtomicRepo(
      ctx.db,
      rightSpecCard.id,
      orderNo,
      purchase.id
    );
    expect(claimedDuringRefund).toBe(false);
    const [cardAfter] = await ctx.db.select().from(productCards).where(eq(productCards.id, rightSpecCard.id));
    expect(cardAfter.status).toBe('available');
  });

  it('4. 退款在途拦截主站/分站补发交付邮件 + 工单精确按 purchaseId 解锁与正常重开闭环', async () => {
    const orderNo = 'ORD-W88-RESEND-001';
    const sealed = await sealDeliveryPayload(ctx.env, orderNo, 'CRED-RESEND-1');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W88-RESEND-001',
      userId: buyerUser.id,
      agentId,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealed,
    });
    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'op-w88-resend-1',
      siteAgentId: agentId,
      mode: 'manual',
      route: 'wallet',
      status: 'pending',
      provider: 'wallet',
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 100,
      amountCny: 100,
    });

    await expect(resendAdminOrderEmail(ctx.env, orderNo)).rejects.toThrow('禁止补发交付邮件');
    await expect(resendAgentOrderEmail(ctx.env, agentCtx, orderNo)).rejects.toThrow('禁止补发交付邮件');

    // 验证 exactPurchaseId 解锁隔离及分站/总控工单状态机流转
    const orderNo2 = 'ORD-W88-TICKET-002';
    const sealed2 = await sealDeliveryPayload(ctx.env, orderNo2, 'CRED-TICKET-2');
    await ctx.db.insert(orders).values({
      orderNo: orderNo2,
      publicOrderNo: 'PUB-W88-TICKET-002',
      userId: buyerUser.id,
      agentId,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId,
      productTitle: 'Wave88 Test Product',
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealed2,
    });
    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W88-FLOW-002',
        siteAgentId: agentId,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo: orderNo2,
        category: 'after_sale',
        subject: 'Flow test',
        status: 'open',
      })
      .returning();

    const [failedPurchase] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo2}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo2}-RP-${ticket.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId,
        specId: 'default',
        quantity: 1,
        upstreamCost: 0,
        status: 'failed',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo2,
      })
      .returning();

    // 传入不匹配的 exactPurchaseId 不得误摘锁
    expect(await detachFailedReplacementTicketLockRepo(ctx.db, ticket.id, failedPurchase.id + 999)).toBe(
      false
    );
    expect(await detachFailedReplacementTicketLockRepo(ctx.db, ticket.id, failedPurchase.id)).toBe(true);

    // 正常分站回复 -> 升级 -> 总控回复 -> 结单 -> 重开
    const agentReply = await replyAgentTicketRepo(
      ctx.db,
      ticket.id,
      agentId,
      '站长',
      '已核实',
      'agent_replied'
    );
    expect(agentReply).toEqual({ outcome: 'updated', status: 'agent_replied' });
    expect(await escalateAgentTicketRepo(ctx.db, ticket.id, agentId, '升级总控')).toBe('escalated');
    expect(await replyAdminTicketRepo(ctx.db, ticket.id, '已解决', 'resolved')).toBe('updated');
    expect(await replyAdminTicketRepo(ctx.db, ticket.id, '补充说明', 'admin_replied')).toBe('updated');
  });
});
