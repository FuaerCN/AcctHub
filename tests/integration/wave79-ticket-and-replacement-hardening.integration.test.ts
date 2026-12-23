import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  mailOutbox,
  orders,
  productCards,
  products,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import {
  addMemberTotpVaultItem,
  batchImportMemberTotpVault,
} from '../../worker/domains/account/account.tickets.service';
import { mapAuthUserRow } from '../../worker/domains/auth/auth.repo';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import {
  deliverReplacementPurchase,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  sealDeliveryPayload,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 79：售后换卡同批次重复卡密拦截、Staging 邮件查单域回退、主键回执抗并发归档与 TOTP 畸形编码容错', () => {
  let ctx: TestAppContext;
  let buyerUser: ReturnType<typeof mapAuthUserRow>;
  let agentId: number;
  let productId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [uBuyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w79-buyer@example.test',
        passwordHash: 'hash_w79_buyer',
        displayName: 'Wave79 Buyer',
        role: 'user',
        balance: 500,
      })
      .returning();
    buyerUser = mapAuthUserRow(uBuyer);

    const [uAgent] = await ctx.db
      .insert(users)
      .values({
        email: 'w79-agent@example.test',
        passwordHash: 'hash_w79_agent',
        displayName: 'Wave79 Agent',
        role: 'agent',
        balance: 0,
      })
      .returning();

    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: uAgent.id,
        slug: 'w79shop',
        brandName: 'Wave79 Shop',
        apiKey: 'ak_w79_1',
        status: 'active',
      })
      .returning();
    agentId = a1.id;

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({
        slug: 'w79-grp',
        name: 'Wave79 Group',
        sortOrder: 1,
      })
      .returning({ id: categoryGroups.id });

    const [cat] = await ctx.db
      .insert(categories)
      .values({
        groupId: grp.id,
        slug: 'w79-cat',
        name: 'Wave79 Cat',
        sortOrder: 1,
      })
      .returning({ id: categories.id });

    const [p1] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w79-prod',
        title: 'Wave79 Product',
        basePrice: 20,
        warrantyType: 'replace',
        warrantyDays: 30,
        stockMode: 'cards',
      })
      .returning({ id: products.id });
    productId = p1.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W79-1] quarantines intra-batch duplicate replacement cards from real upstream into orphan without delivering', async () => {
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W79 Real Upstream',
        adapterType: 'yiciyuan',
        baseUrl: 'https://up.w79.example',
        apiKeyEnc: 'k_w79',
      })
      .returning({ id: upstreamSources.id });

    const orderNo = 'ORD-W79-DUP-1';
    const sealedInitial = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-1\nORIG-CARD-2');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W79-DUP-1',
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave79 Product',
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
        ticketNo: 'TK-W79-DUP-1',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '换卡测试',
        status: 'open',
      })
      .returning();

    const [purchase] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: src.id,
        sourceName: 'W79 Real Upstream',
        productId,
        specId: 'default',
        upstreamItemId: 'item_1',
        quantity: 2,
        upstreamCost: 10,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      purchase,
      ['BRAND-NEW-DUP-999', 'BRAND-NEW-DUP-999'],
      'UP-DUP-999',
      10,
      'https://main.w79.example'
    );
    expect(outcome).toBe('orphan');

    const [afterPurchase] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, purchase.id));
    expect(afterPurchase.status).toBe('orphan');
    expect(afterPurchase.errorMessage).toContain('同批次返回重复卡密');

    const [afterOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(afterOrder.deliveredPayload).toBe(sealedInitial);
  });

  it('[W79-2] rejects .localhost lookupUrl in staging sendReplacementMail and falls back to active primary custom domain', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'shop.w79.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      verificationToken: 'accthub-verify=w79mail',
      sslStatus: 'active',
    });

    const stagingEnv = {
      ...ctx.env,
      APP_ENV: 'staging',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'stg1',
        keys: { stg1: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=' },
      }),
    };
    await saveSiteMailConfig(stagingEnv, agentId, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_name: 'Wave79 Shop',
      from_email: 'no-reply@shop.w79.example',
      api_key: 're_test_w79_key',
    });

    const orderNo = 'ORD-W79-MAIL-1';
    const sealedInitial = await sealDeliveryPayload(stagingEnv, orderNo, 'ORIG-MAIL-1');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W79-MAIL-1',
      agentId,
      tenantSlug: 'w79shop',
      lookupUrl: 'http://w79shop.localhost:8787/orders',
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave79 Product',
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
        ticketNo: 'TK-W79-MAIL-1',
        siteAgentId: agentId,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '邮件域名回退测试',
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
      stagingEnv,
      JSON.stringify(['REPLACE-MAIL-CARD-W79']),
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
        return new Response(JSON.stringify({ id: 'email_w79_ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const mailRes = await sendReplacementMail(stagingEnv, ticket.id, 'http://localhost:8787');
    expect(mailRes.mailStatus).toBe('sent');
    expect(sentHtml).toContain('https://shop.w79.example/orders');
    expect(sentHtml).not.toContain('w79shop.localhost');

    const outboxRows = await ctx.db.select().from(mailOutbox).where(eq(mailOutbox.ownerAgentId, agentId));
    expect(outboxRows.length).toBeGreaterThanOrEqual(1);
  });

  it('[W79-3] delivers local fallback replacement and returns succeeded receipt via primary-key lookup', async () => {
    const orderNo = 'ORD-W79-LOCAL-1';
    const sealedInitial = await sealDeliveryPayload(ctx.env, orderNo, 'OLD-LOCAL-CARD-1');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W79-LOCAL-1',
      userId: buyerUser.id,
      productId,
      productTitle: 'Wave79 Product',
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

    const sealedFresh = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'FRESH-LOCAL-CARD-W79'
    );
    await ctx.db.insert(productCards).values({
      productId,
      specId: 'default',
      cardContent: sealedFresh,
      status: 'available',
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W79-LOCAL-1',
        siteAgentId: 0,
        userId: buyerUser.id,
        contactEmail: buyerUser.email,
        orderNo,
        category: 'after_sale',
        subject: '本地兜底换新',
        status: 'open',
      })
      .returning();

    const receipt = await procureAfterSaleReplacementForTicket(ctx.env, {
      ticketId: ticket.id,
      quantity: 1,
      originUrl: 'https://main.w79.example',
    });
    expect(receipt.status).toBe('delivered');
    expect(receipt.cards).toEqual(['FRESH-LOCAL-CARD-W79']);
  });

  it('[W79-4] handles malformed percent-encoding in otpauth secret without throwing uncaught URIError 500', async () => {
    await expect(
      addMemberTotpVaultItem(ctx.env, buyerUser, {
        issuer: 'BrokenURI',
        account_name: 'a@example.test',
        secret: 'otpauth://totp/Broken?secret=%E0%A4%A',
        digits: 6,
        period: 30,
      })
    ).rejects.toMatchObject({ status: 400 });

    const added = await addMemberTotpVaultItem(ctx.env, buyerUser, {
      issuer: 'RecoveredURI',
      account_name: 'b@example.test',
      secret: 'secret=JBSWY3DPEHPK3PXP%ZZ',
      digits: 6,
      period: 30,
    });
    expect(added.ok).toBe(true);
    expect(added.item.secret).toBe('JBSWY3DPEHPK3PXPZZ');

    const batch = await batchImportMemberTotpVault(ctx.env, buyerUser, {
      items: [
        {
          issuer: 'Bad',
          account_name: 'bad@test',
          secret: 'otpauth://totp/X?secret=%E0%A4%A',
          digits: 6,
          period: 30,
        },
        {
          issuer: 'Good',
          account_name: 'good@test',
          secret: 'otpauth://totp/Y?secret=KRSXG5CTMVRXEZLU%ZZ',
          digits: 6,
          period: 30,
        },
      ],
    });
    expect(batch.ok).toBe(true);
    expect(batch.imported).toBe(1);
  });
});
