import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  users,
} from '../../worker/db/schema/index';
import {
  deliverReplacementPurchase,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import { INVENTORY_CREDENTIAL_SCOPE, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret, sha256Hex } from '../../worker/infra/crypto';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 104：本地兜底换卡 CAS 重复/样例卡密拦截回库与生产换新邮件查单链接强校验', () => {
  let ctx: TestAppContext;
  let agentId: number;
  let buyerUser: { id: number; email: string };
  let productId: number;

  beforeEach(async () => {
    ctx = await createTestApp();

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w104_pro',
        name: 'W104 Pro',
        allowCustomDomain: 1,
        maxCustomDomains: 5,
      })
      .returning();

    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w104-owner@example.test',
        displayName: 'W104 Owner',
        passwordHash: 'hash',
        role: 'agent',
        balance: 0,
      })
      .returning();

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        tierId: tier.id,
        slug: 'w104shop',
        brandName: 'W104 Shop',
        apiKey: 'w104-key',
        apiKeyHash: await sha256Hex('w104-key'),
        status: 'active',
      })
      .returning();
    agentId = agent.id;

    const [buyer] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: agentId,
        email: 'w104-buyer@example.test',
        displayName: 'W104 Buyer',
        passwordHash: 'hash',
        role: 'member',
        balance: 100,
      })
      .returning();
    buyerUser = { id: buyer.id, email: buyer.email };

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w104-grp', name: 'W104 Grp', nameEn: 'W104 Grp' })
      .returning();

    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w104-cat', name: 'W104 Cat', nameEn: 'W104 Cat' })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w104-prod',
        title: 'Wave104 Product',
        basePrice: 20,
        stockMode: 'cards',
        isActive: 1,
        warrantyType: 'days',
        warrantyDays: 30,
      })
      .returning();
    productId = prod.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 本地兜底换卡在 CAS 交付前发现卡密与原订单已交付凭证重复时，原子中止并释放已占卡密回库', async () => {
    const orderNo = 'ORD-W104-DUP-1';
    const sealedInitial = await sealDeliveryPayload(ctx.env, orderNo, 'ALREADY-DELIVERED-CARD-W104');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W104-DUP-1',
      agentId: 0,
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave104 Product',
      specId: 'default',
      specName: 'Default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      contactEmail: buyerUser.email,
      status: 'delivered',
      deliveredPayload: sealedInitial,
      deliveredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W104-DUP-1',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '本地兜底重复凭证拦截测试',
        status: 'open',
      })
      .returning();

    const sealedCard = await encryptSecret(
      ctx.env,
      'ALREADY-DELIVERED-CARD-W104',
      INVENTORY_CREDENTIAL_SCOPE
    );
    const [cardRow] = await ctx.db
      .insert(productCards)
      .values({
        ownerAgentId: 0,
        productId,
        specId: 'default',
        cardContent: sealedCard,
        status: 'sold',
        orderNo,
      })
      .returning({ id: productCards.id });

    const [rpRow] = await ctx.db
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
        rawResponseJson: JSON.stringify({ local_card_ids: [cardRow.id] }),
        cardsJson: '[]',
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      rpRow,
      ['ALREADY-DELIVERED-CARD-W104'],
      `LOCAL-RP-${ticket.id}-A1`,
      0,
      'https://main.w104.example'
    );
    expect(outcome).toBe('orphan');

    const [afterRp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, rpRow.id));
    expect(afterRp.status).toBe('failed');
    expect(afterRp.replacementTicketId).toBeNull();
    expect(afterRp.errorMessage).toContain('重复凭证');

    const [afterCard] = await ctx.db.select().from(productCards).where(eq(productCards.id, cardRow.id));
    expect(afterCard.status).toBe('available');
    expect(afterCard.orderNo).toBeNull();

    const [afterOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(afterOrder.deliveredPayload).toBe(sealedInitial);
  });

  it('2. 本地兜底换卡在 CAS 交付阶段拦截同批重复卡密并全量回库，不污染原订单', async () => {
    const orderNo = 'ORD-W104-INTRADUP-1';
    const sealedInitial = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-A\nORIG-CARD-B');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W104-INTRADUP-1',
      agentId: 0,
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave104 Product',
      specId: 'default',
      specName: 'Default',
      quantity: 2,
      unitPrice: 20,
      totalAmount: 40,
      paymentMethod: 'balance',
      contactEmail: buyerUser.email,
      status: 'delivered',
      deliveredPayload: sealedInitial,
      deliveredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W104-INTRADUP-1',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '本地兜底同批重复拦截',
        status: 'open',
      })
      .returning();

    const sealedDup = await encryptSecret(ctx.env, 'SAME-CARD-W104', INVENTORY_CREDENTIAL_SCOPE);
    const [c1, c2] = await ctx.db
      .insert(productCards)
      .values([
        { ownerAgentId: 0, productId, specId: 'default', cardContent: sealedDup, status: 'sold', orderNo },
        { ownerAgentId: 0, productId, specId: 'default', cardContent: sealedDup, status: 'sold', orderNo },
      ])
      .returning({ id: productCards.id });

    const [rpRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId,
        specId: 'default',
        quantity: 2,
        upstreamCost: 0,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
        rawResponseJson: JSON.stringify({ local_card_ids: [c1.id, c2.id] }),
        cardsJson: '[]',
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      rpRow,
      ['SAME-CARD-W104', 'SAME-CARD-W104'],
      `LOCAL-RP-${ticket.id}-A1`,
      0,
      'https://main.w104.example'
    );
    expect(outcome).toBe('orphan');

    const cardsAfter = await ctx.db
      .select({ id: productCards.id, status: productCards.status })
      .from(productCards)
      .where(eq(productCards.productId, productId));
    expect(cardsAfter.every((c) => c.status === 'available')).toBe(true);
  });

  it('3. 生产环境 sendReplacementMail 拒绝分站非标准端口/明文 HTTP lookupUrl 并回退有效主域名', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'shop.w104.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      verificationToken: 'accthub-verify=w104mail',
      sslStatus: 'active',
    });

    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'prod1',
        keys: { prod1: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=' },
      }),
    };
    await saveSiteMailConfig(prodEnv, agentId, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_name: 'Wave104 Shop',
      from_email: 'no-reply@shop.w104.example',
      api_key: 're_test_w104_key',
    });

    const orderNo = 'ORD-W104-MAIL-PORT';
    const sealedInitial = await sealDeliveryPayload(prodEnv, orderNo, 'ORIG-W104-PORT');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W104-MAIL-PORT',
      agentId,
      tenantSlug: 'w104shop',
      lookupUrl: 'https://shop.w104.example:8443/orders',
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave104 Product',
      specId: 'default',
      specName: 'Default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      contactEmail: buyerUser.email,
      status: 'delivered',
      deliveredPayload: sealedInitial,
      deliveredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W104-MAIL-PORT',
        siteAgentId: agentId,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '端口回退测试',
        status: 'resolved',
      })
      .returning();

    const [rpRow] = await ctx.db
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
      .returning({ id: upstreamOrders.id });
    const sealedRpCards = await encryptSecret(
      prodEnv,
      JSON.stringify(['REPL-PORT-CARD-W104']),
      `upstream-cards:${rpRow.id}`
    );
    await ctx.db
      .update(upstreamOrders)
      .set({ cardsJson: sealedRpCards })
      .where(eq(upstreamOrders.id, rpRow.id));

    let sentHtml = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.resend.com/emails')) {
        const body = JSON.parse(String(init?.body || '{}')) as { html?: string };
        sentHtml = body.html || '';
        return new Response(JSON.stringify({ id: 'email_w104_sub_ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const mailRes = await sendReplacementMail(prodEnv, ticket.id, 'http://localhost:8787');
    expect(mailRes.mailStatus).toBe('sent');
    expect(sentHtml).toContain('https://shop.w104.example/orders');
    expect(sentHtml).not.toContain(':8443');
  });

  it('4. 生产环境主站 sendReplacementMail 过滤非 HTTPS/非标准端口/localhost 查单链接', async () => {
    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'prod1',
        keys: { prod1: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=' },
      }),
    };
    await saveSiteMailConfig(prodEnv, 0, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_name: 'Wave104 Main',
      from_email: 'no-reply@main.w104.example',
      api_key: 're_test_w104_main_key',
    });

    const orderNo = 'ORD-W104-MAIN-MAIL';
    const sealedInitial = await sealDeliveryPayload(prodEnv, orderNo, 'ORIG-W104-MAIN');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W104-MAIN-MAIL',
      agentId: 0,
      lookupUrl: 'http://main.w104.example:8080/orders',
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave104 Product',
      specId: 'default',
      specName: 'Default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      contactEmail: buyerUser.email,
      status: 'delivered',
      deliveredPayload: sealedInitial,
      deliveredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W104-MAIN-MAIL',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '主站查单链接安全过滤测试',
        status: 'resolved',
      })
      .returning();

    const [rpRow] = await ctx.db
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
      .returning({ id: upstreamOrders.id });
    const sealedRpCards = await encryptSecret(
      prodEnv,
      JSON.stringify(['REPL-MAIN-CARD-W104']),
      `upstream-cards:${rpRow.id}`
    );
    await ctx.db
      .update(upstreamOrders)
      .set({ cardsJson: sealedRpCards })
      .where(eq(upstreamOrders.id, rpRow.id));

    let sentHtml = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.resend.com/emails')) {
        const body = JSON.parse(String(init?.body || '{}')) as { html?: string };
        sentHtml = body.html || '';
        return new Response(JSON.stringify({ id: 'email_w104_main_ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const mailRes = await sendReplacementMail(prodEnv, ticket.id, 'http://localhost:8787');
    expect(mailRes.mailStatus).toBe('sent');
    expect(sentHtml).not.toContain('http://main.w104.example:8080');
    expect(sentHtml).not.toContain('localhost:8787');
  });
});
