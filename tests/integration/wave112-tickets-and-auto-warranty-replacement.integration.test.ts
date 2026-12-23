import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  siteSettings,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { createMemberTicket } from '../../worker/domains/account/account.tickets.service';
import { updateAdminNotifyConfig } from '../../worker/domains/admin/admin.support.service';
import { attachOrderInfoToTickets } from '../../worker/domains/orders/order-snapshot.repo';
import {
  pollSingleUpstreamOrder,
  settleAsyncUpstreamCardsOutcome,
} from '../../worker/domains/upstream/upstream.poll.service';
import { INVENTORY_CREDENTIAL_SCOPE, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 112：工单售后与自动质保换卡（异步同批重复隔离、货源启停快照、在途换新拦截与告警配置原子校验）', () => {
  let ctx: TestAppContext;
  let buyer: typeof users.$inferSelect;
  let productId: number;

  beforeEach(async () => {
    ctx = await createTestApp();

    const [createdBuyer] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w112-buyer@example.test',
        displayName: 'W112 Buyer',
        passwordHash: 'hash',
        role: 'member',
        balance: 200,
      })
      .returning();
    buyer = createdBuyer;

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w112-grp', name: 'W112 Grp', nameEn: 'W112 Grp' })
      .returning();

    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w112-cat', name: 'W112 Cat', nameEn: 'W112 Cat' })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w112-prod',
        title: 'Wave112 Product',
        basePrice: 30,
        stockMode: 'cards',
        warrantyType: 'replace',
        warrantyDays: 30,
        warrantySummary: '30天质保换新',
      })
      .returning();
    productId = prod.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 异步换新回执与待落盘自愈：同批重复卡密立即隔离至 orphan，避免滞留 pending 死循环', async () => {
    const [source] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W112 Real Source',
        adapterType: 'generic_json',
        baseUrl: 'https://upstream.example.test',
        status: 'active',
      })
      .returning();

    const orderNo = 'ORD-W112-DUP-001';
    const sealedOrig = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-1\nORIG-CARD-2');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W112-DUP-001',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave112 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 30,
      totalAmount: 60,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: sealedOrig,
      deliveredAt: new Date().toISOString(),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W112-DUP-001',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '账号异常申请换新',
        status: 'open',
        escalatedToAdmin: 1,
      })
      .returning();

    const [upOrder1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId,
        specId: 'default',
        upstreamItemId: 'item-1',
        upstreamSpecId: 'spec-1',
        quantity: 2,
        upstreamCost: 20,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const settled = await settleAsyncUpstreamCardsOutcome(ctx.env, {
      upOrder: upOrder1,
      sourceId: source.id,
      cards: ['DUP-ASYNC-CARD', 'DUP-ASYNC-CARD'],
      upstreamOrderNo: 'UP-DUP-001',
      actualCost: 20,
      originUrl: 'https://shop.example.test',
    });
    expect(settled.status).toBe('orphan');

    const [after1] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder1.id));
    expect(after1.status).toBe('orphan');
    expect(after1.errorMessage).toContain('同批次返回重复卡密');

    // 验证已密封落盘的同批重复卡密在 pollSingleUpstreamOrder 自愈分支也会立即转为 orphan
    const [ticket2] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W112-DUP-002',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '二次验证自愈隔离',
        status: 'open',
        escalatedToAdmin: 1,
      })
      .returning();

    const [upOrder2] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket2.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket2.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId,
        specId: 'default',
        upstreamItemId: 'item-1',
        upstreamSpecId: 'spec-1',
        quantity: 2,
        upstreamCost: 20,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket2.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const sealedDup = await encryptSecret(
      ctx.env,
      JSON.stringify(['DUP-SAVED-1', 'DUP-SAVED-1']),
      `upstream-cards:${upOrder2.id}`
    );
    await ctx.db
      .update(upstreamOrders)
      .set({ cardsJson: sealedDup, upstreamOrderNo: 'UP-DUP-002' })
      .where(eq(upstreamOrders.id, upOrder2.id));

    const polled = await pollSingleUpstreamOrder(ctx.env, upOrder2.id, 'https://shop.example.test');
    expect(polled.status).toBe('orphan');
    expect(polled.cards).toEqual([]);
  });

  it('2. 工单订单快照 has_bindings 严格校验上游货源启停与 upstream_only 隔离', async () => {
    const [disabledSource] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'Disabled Source',
        adapterType: 'generic_json',
        baseUrl: 'https://disabled.example.test',
        status: 'disabled',
      })
      .returning();

    await ctx.db.insert(productUpstreamBindings).values({
      productId,
      specId: 'default',
      sourceId: disabledSource.id,
      upstreamItemId: 'u-1',
      upstreamSpecId: 's-1',
      isEnabled: 1,
      fulfillmentMode: 'upstream_only',
    });

    // 即使本地存在可用卡密，由于绑定声明了 upstream_only 且货源已停用，has_bindings 必须为 false
    await ctx.db.insert(productCards).values({
      ownerAgentId: 0,
      productId,
      specId: 'default',
      cardContent: await encryptSecret(ctx.env, 'LOCAL-CARD-1', INVENTORY_CREDENTIAL_SCOPE),
      status: 'available',
      isLoop: 0,
      selectFee: 0,
    });

    const orderNo = 'ORD-W112-BIND-001';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W112-BIND-001',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave112 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD'),
      deliveredAt: new Date().toISOString(),
    });

    const ticketStub = {
      id: 1,
      site_agent_id: 0,
      user_id: buyer.id,
      contact_email: buyer.email,
      order_no: orderNo,
    };

    const [disabledSnap] = await attachOrderInfoToTickets(ctx.env, [ticketStub], false, true);
    expect(disabledSnap.order_info?.upstream_info?.has_bindings).toBe(false);

    // 启用上游货源后，has_bindings 立即转为 true
    await ctx.db
      .update(upstreamSources)
      .set({ status: 'active' })
      .where(eq(upstreamSources.id, disabledSource.id));

    const [enabledSnap] = await attachOrderInfoToTickets(ctx.env, [ticketStub], false, true);
    expect(enabledSnap.order_info?.upstream_info?.has_bindings).toBe(true);
  });

  it('3. 订单存在在途售后换新采购时，createMemberTicket 精准拦截并给出明确冲突提示', async () => {
    const orderNo = 'ORD-W112-INFLIGHT-001';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W112-INFLIGHT-001',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      contactEmail: buyer.email,
      productId,
      productTitle: 'Wave112 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      channel: 'balance',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD'),
      deliveredAt: new Date().toISOString(),
    });

    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: `${orderNo}-RP-999`,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo}-RP-999`,
      sourceId: 0,
      sourceName: '本地卡密库兜底',
      productId,
      specId: 'default',
      quantity: 1,
      upstreamCost: 0,
      status: 'pending',
      purpose: 'after_sale_replace',
      replacementOrderNo: orderNo,
    });

    const authUser = {
      id: buyer.id,
      email: buyer.email,
      display_name: buyer.displayName,
      role: 'user' as const,
      site_agent_id: 0,
      balance: 200,
      total_recharged: 200,
    };
    const tenant = {
      isSubAgent: false,
      agentId: null,
      ownerUserId: null,
      slug: null,
      brandName: null,
      brandTagline: null,
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'main' as const,
      matchedHostname: 'localhost',
    };

    await expect(
      createMemberTicket(ctx.env, authUser, tenant, {
        order_no: orderNo,
        category: 'after_sale',
        subject: '再次提交售后工单',
        content: '测试在途换新阻断',
      })
    ).rejects.toThrow('已有待确认的售后换新采购，请等待换新结果落定后再发起新工单');

    const tickets = await ctx.db.select().from(supportTickets);
    expect(tickets).toHaveLength(0);
  });

  it('4. updateAdminNotifyConfig 前置校验 Webhook URL，拦截非法输入时零部分写入 TG 凭据', async () => {
    await ctx.db.insert(siteSettings).values([
      { key: 'notify_tg_bot_token', value: 'orig-sealed-token' },
      { key: 'notify_tg_chat_id', value: 'orig-chat-id' },
      { key: 'notify_webhook_url', value: 'https://valid.example.test/hook' },
    ]);

    await expect(
      updateAdminNotifyConfig(ctx.env, {
        tg_bot_token: '123456789:NEW_TOKEN_SHOULD_NOT_PERSIST',
        tg_chat_id: 'new-chat-should-not-persist',
        webhook_url: 'https://valid.example.test/hook#forbidden-fragment',
      })
    ).rejects.toThrow('运维通知 Webhook URL 不允许包含 # 片段');

    const rows = await ctx.db.select().from(siteSettings);
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    expect(map.notify_tg_bot_token).toBe('orig-sealed-token');
    expect(map.notify_tg_chat_id).toBe('orig-chat-id');
    expect(map.notify_webhook_url).toBe('https://valid.example.test/hook');
  });
});
