import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  siteSettings,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import {
  deliverReplacementPurchase,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import { fallbackReplaceFromLocalStock } from '../../worker/domains/upstream/upstream.replacement-local.service';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  sealDeliveryPayload,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import * as mailInfra from '../../worker/infra/mail';
import * as securityInfra from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 120：工单售后与自动质保换卡（分站换新邮件域名边界、上游换新目录缓存推进、多行嵌套重复凭证拦截）', () => {
  let ctx: TestAppContext;
  let buyer: typeof users.$inferSelect;
  let productId: number;

  beforeEach(async () => {
    ctx = await createTestApp();

    const [createdBuyer] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w120-buyer@example.test',
        displayName: 'W120 Buyer',
        passwordHash: 'hash',
        role: 'member',
        balance: 300,
      })
      .returning();
    buyer = createdBuyer;

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w120-grp', name: 'W120 Grp', nameEn: 'W120 Grp' })
      .returning();

    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w120-cat', name: 'W120 Cat', nameEn: 'W120 Cat' })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w120-prod',
        title: 'Wave120 Product',
        basePrice: 40,
        stockMode: 'cards',
        warrantyType: 'full_period',
        warrantyDays: 30,
        warrantySummary: '30天全周期质保',
      })
      .returning();
    productId = prod.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 分站换新邮件 lookupUrl 必须拦截已吊销中性域名与 CNAME 目标，禁止回退到已吊销中性域', async () => {
    await ctx.db.insert(siteSettings).values([
      { key: 'cf_saas_neutral_base_domain', value: 'shop.neutral.test' },
      { key: 'cf_saas_cname_target', value: 'cname.neutral.test' },
    ]);

    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w120-agent@example.test',
        displayName: 'W120 Agent',
        passwordHash: 'hash',
        role: 'agent',
        balance: 100,
      })
      .returning();

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'shop-w120',
        brandName: 'W120 分站',
        apiKey: 'ak_w120_test_key',
        status: 'active',
      })
      .returning();

    // 将中性子域名显式写入 tenant_domains 并标记为 revoked
    await ctx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'shop-w120.shop.neutral.test',
      status: 'revoked',
      isPrimary: 0,
    });

    const orderNo = 'ORD-W120-MAIL-001';
    const sealedOrig = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-W120-MAIL-1');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W120-MAIL-001',
      userId: buyer.id,
      agentId: agent.id,
      tenantSlug: 'shop-w120',
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave120 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealedOrig,
      lookupUrl: 'https://shop-w120.shop.neutral.test/orders?no=PUB-W120-MAIL-001',
      deliveredAt: new Date().toISOString(),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W120-MAIL-001',
        siteAgentId: agent.id,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '换新邮件域名校验',
        status: 'resolved',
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
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
        replacementMailStatus: 'pending',
        cardsJson: '[]',
      })
      .returning();

    const sealedCards = await encryptSecret(
      ctx.env,
      JSON.stringify(['FRESH-W120-MAIL-CARD']),
      `upstream-cards:${purchase.id}`
    );
    await ctx.db
      .update(upstreamOrders)
      .set({ cardsJson: sealedCards })
      .where(eq(upstreamOrders.id, purchase.id));

    const mailSpy = vi
      .spyOn(mailInfra, 'dispatchOrderDeliveryEmail')
      .mockResolvedValue({ ok: true, mail_status: 'pending' });

    // 场景 A：无有效自定义主域名，且中性域已被 revoked -> lookupUrl 必须置空，严禁回发已吊销中性域
    await sendReplacementMail(ctx.env, ticket.id, 'https://main.example.test', true);
    expect(mailSpy).toHaveBeenCalledTimes(1);
    expect(mailSpy.mock.calls[0]?.[1].lookupUrl).toBeUndefined();

    // 场景 B：添加有效自定义主域名，并将订单 lookupUrl 篡改为 CNAME 目标 -> 必须丢弃 CNAME 目标并回退至有效主域名
    await ctx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'active-w120.custom.test',
      status: 'active',
      isPrimary: 1,
    });
    await ctx.db
      .update(orders)
      .set({ lookupUrl: 'https://cname.neutral.test/orders' })
      .where(eq(orders.orderNo, orderNo));
    await ctx.db
      .update(upstreamOrders)
      .set({ replacementMailStatus: 'failed' })
      .where(eq(upstreamOrders.id, purchase.id));

    await sendReplacementMail(ctx.env, ticket.id, 'https://main.example.test', true);
    expect(mailSpy).toHaveBeenCalledTimes(2);
    expect(mailSpy.mock.calls[1]?.[1].lookupUrl).toBe('https://active-w120.custom.test/orders');
  });

  it('2. 上游售后换新成功扣减 cachedStock 时必须同步推进目录边缘缓存版本', async () => {
    const [source] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W120 Upstream Source',
        adapterType: 'generic_json',
        baseUrl: 'https://upstream-w120.example.test',
        status: 'active',
      })
      .returning();

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId,
        specId: 'default',
        sourceId: source.id,
        upstreamItemId: 'ITEM-W120',
        upstreamSpecId: 'SPEC-W120',
        cachedStock: 10,
        cachedCost: 15,
        isEnabled: 1,
      })
      .returning();

    const orderNo = 'ORD-W120-CACHE-001';
    const sealedOrig = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CACHE-CARD-1');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W120-CACHE-001',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave120 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 40,
      totalAmount: 80,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealedOrig,
      deliveredAt: new Date().toISOString(),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W120-CACHE-001',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '上游换新目录缓存推进测试',
        status: 'open',
      })
      .returning();

    const [purchase] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        bindingId: binding.id,
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W120',
        upstreamSpecId: 'SPEC-W120',
        quantity: 2,
        upstreamCost: 30,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const bumpSpy = vi.spyOn(securityInfra, 'bumpEdgeCacheVersion');
    vi.spyOn(mailInfra, 'dispatchOrderDeliveryEmail').mockResolvedValue({
      ok: true,
      mail_status: 'pending',
    });

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      purchase,
      ['FRESH-CACHE-CARD-1', 'FRESH-CACHE-CARD-2'],
      'UP-W120-CACHE-001',
      30,
      'https://main.example.test'
    );

    expect(outcome).toBe('succeeded');
    expect(bumpSpy).toHaveBeenCalledWith({ scope: 'catalog' });

    const [updatedBinding] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.id, binding.id));
    expect(updatedBinding?.cachedStock).toBe(8);
  });

  it('3. 上游多行卡密载荷嵌套已交付原凭证行时必须拦截封存至 orphan，禁止污染原订单载荷', async () => {
    const [source] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W120 MultiLine Source',
        adapterType: 'generic_json',
        baseUrl: 'https://upstream-w120-dup.example.test',
        status: 'active',
      })
      .returning();

    const orderNo = 'ORD-W120-MULTILINE-001';
    const sealedOrig = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-LINE-ALPHA\nORIG-LINE-BETA');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W120-MULTILINE-001',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave120 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealedOrig,
      deliveredAt: new Date().toISOString(),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W120-MULTILINE-001',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '多行嵌套重复凭证拦截',
        status: 'open',
      })
      .returning();

    const [purchase] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W120-ML',
        upstreamSpecId: 'SPEC-W120-ML',
        quantity: 1,
        upstreamCost: 12,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      purchase,
      ['FRESH-HEADER-NOTE\nORIG-LINE-ALPHA'],
      'UP-W120-ML-001',
      12,
      'https://main.example.test'
    );

    expect(outcome).toBe('orphan');
    const [updatedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    const plainAfter = await readDeliveryPayload(ctx.env, orderNo, updatedOrder?.deliveredPayload || '');
    expect(plainAfter).toBe('ORIG-LINE-ALPHA\nORIG-LINE-BETA');

    const [updatedPurchase] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, purchase.id));
    expect(updatedPurchase?.status).toBe('orphan');
    expect(updatedPurchase?.errorMessage).toContain('重复');
  });

  it('4. 本地卡密库兜底换新跳过多行嵌套已交付凭证的候选卡密，精准认领全新卡密', async () => {
    const orderNo = 'ORD-W120-LOCAL-001';
    const sealedOrig = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-LOCAL-SECRET-1');
    const [orderRow] = await ctx.db
      .insert(orders)
      .values({
        orderNo,
        publicOrderNo: 'PUB-W120-LOCAL-001',
        userId: buyer.id,
        agentId: 0,
        productOwnerAgentId: 0,
        contactEmail: buyer.email,
        productId,
        productTitle: 'Wave120 Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 40,
        totalAmount: 40,
        paymentMethod: 'balance',
        channel: 'balance',
        status: 'delivered',
        deliveredPayload: sealedOrig,
        deliveredAt: new Date().toISOString(),
      })
      .returning();

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W120-LOCAL-001',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '本地兜底跳过嵌套重复卡密',
        status: 'open',
      })
      .returning();

    const overlappingCardContent = await encryptSecret(
      ctx.env,
      'HEADER-INFO\nORIG-LOCAL-SECRET-1',
      INVENTORY_CREDENTIAL_SCOPE
    );
    const freshCardContent = await encryptSecret(ctx.env, 'FRESH-LOCAL-SECRET-2', INVENTORY_CREDENTIAL_SCOPE);

    const [overlappingCard] = await ctx.db
      .insert(productCards)
      .values({
        productId,
        specId: 'default',
        ownerAgentId: 0,
        cardContent: overlappingCardContent,
        status: 'available',
        isLoop: 0,
        selectFee: 0,
      })
      .returning();

    const [freshCard] = await ctx.db
      .insert(productCards)
      .values({
        productId,
        specId: 'default',
        ownerAgentId: 0,
        cardContent: freshCardContent,
        status: 'available',
        isLoop: 0,
        selectFee: 0,
      })
      .returning();

    vi.spyOn(mailInfra, 'dispatchOrderDeliveryEmail').mockResolvedValue({
      ok: true,
      mail_status: 'pending',
    });

    const res = await fallbackReplaceFromLocalStock(ctx.env, ctx.db, {
      order: orderRow,
      ticket,
      quantity: 1,
      note: '本地自动兜底换新',
      originUrl: 'https://main.example.test',
      upstreamErrors: [],
    });

    expect(res.kind).toBe('delivered');
    if (res.kind === 'delivered') {
      expect(res.cards).toEqual(['FRESH-LOCAL-SECRET-2']);
    }

    const [overlapAfter] = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, overlappingCard.id));
    const [freshAfter] = await ctx.db.select().from(productCards).where(eq(productCards.id, freshCard.id));
    expect(overlapAfter?.status).toBe('available');
    expect(freshAfter?.status).toBe('sold');
  });
});
