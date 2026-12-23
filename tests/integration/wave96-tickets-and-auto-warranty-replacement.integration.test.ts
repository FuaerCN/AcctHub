import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  products,
  productUpstreamBindings,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { appendMemberTicketReply } from '../../worker/domains/account/account.tickets.repo';
import { replyMemberTicket } from '../../worker/domains/account/account.tickets.service';
import { updateAdminTicketStatusRepo } from '../../worker/domains/admin/admin.ops.repo';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import { sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 96：工单状态跃迁守卫与上游同步重复换卡即时隔离', () => {
  let ctx: TestAppContext;
  let userId: number;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    ctx = await createTestApp();

    const [user] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w96-buyer@example.test',
        displayName: 'W96 Buyer',
        passwordHash: 'hash',
        role: 'user',
        balance: 0,
      })
      .returning();
    userId = user.id;

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w96-grp', name: 'W96 Group' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w96-cat', name: 'W96 AI' })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w96-warranty-sku',
        title: 'W96 Pro Account',
        basePrice: 50,
        warrantyType: 'replace',
        warrantyDays: 30,
        warrantySummary: '30天质保换新',
        stockMode: 'cards',
      })
      .returning();
    productId = prod.id;

    const [source] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W96 Direct Upstream',
        adapterType: 'generic_json',
        baseUrl: 'https://upstream.w96.com',
        orderUrl: 'https://upstream.w96.com/api/orders',
        apiKeyEnc: '',
        apiSecretEnc: '',
        status: 'active',
      })
      .returning();
    sourceId = source.id;

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId,
        specId: 'default',
        sourceId,
        upstreamItemId: 'item-w96',
        upstreamSpecId: 'spec-w96',
        cachedCost: 20,
        cachedStock: 10,
        priority: 1,
        isEnabled: 1,
      })
      .returning();
    bindingId = binding.id;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    ctx.close();
  });

  async function seedDeliveredOrderAndTicket(orderNo: string, quantity = 2, ticketStatus = 'open') {
    const sealed = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-1\nORIG-CARD-2');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      userId,
      agentId: 0,
      productOwnerAgentId: 0,
      productId,
      productTitle: 'W96 Pro Account',
      specId: 'default',
      specName: '默认',
      quantity,
      unitPrice: 50,
      totalAmount: 50 * quantity,
      paymentMethod: 'balance',
      contactEmail: 'w96-buyer@example.test',
      status: 'delivered',
      deliveredPayload: sealed,
      warrantyType: 'replace',
      warrantyDays: 30,
      warrantySummary: '30天质保换新',
      deliveredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: `TK-${orderNo}`,
        siteAgentId: 0,
        userId,
        contactEmail: 'w96-buyer@example.test',
        orderNo,
        category: 'after_sale',
        subject: '质保换卡测试',
        status: ticketStatus,
        escalatedToAdmin: 1,
      })
      .returning();

    return { orderNo, ticket, sealed };
  }

  it('1. 同步上游多件换卡返回同批次重复卡密时，立即进入 orphan 隔离并封存证据，不滞留 pending', async () => {
    const { orderNo, ticket, sealed } = await seedDeliveredOrderAndTicket('ORD-W96-SYNC-DUP', 2);

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            order_no: 'UP-W96-DUP-001',
            status: 'succeeded',
            cost: 40,
            cards: ['DUP-KEY-96', 'DUP-KEY-96'],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof globalThis.fetch;

    const receipt = await procureAfterSaleReplacementForTicket(ctx.env, {
      ticketId: ticket.id,
      quantity: 2,
      originUrl: 'https://shop.w96.test',
    });

    expect(receipt.status).toBe('orphan');
    expect(receipt.cards).toEqual([]);
    expect(receipt.errorMessage).toContain('重复卡密');

    const [upRow] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.replacementTicketId, ticket.id));
    expect(upRow.status).toBe('orphan');
    expect(upRow.cardsJson).not.toBe('[]');

    const [orderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderAfter.deliveredPayload).toBe(sealed);
  });

  it('2. 在途 pending 换新单若已落盘同批次重复卡密，重试自愈时同样立即隔离至 orphan', async () => {
    const { orderNo, ticket } = await seedDeliveredOrderAndTicket('ORD-W96-HEAL-DUP', 2);

    const [pendingRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId,
        sourceName: 'W96 Direct Upstream',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'item-w96',
        upstreamSpecId: 'spec-w96',
        quantity: 2,
        upstreamOrderNo: 'UP-W96-HEAL-002',
        upstreamCost: 40,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
        cardsJson: '[]',
      })
      .returning();

    const sealedDup = await encryptSecret(
      ctx.env,
      JSON.stringify(['HEAL-DUP-96', 'HEAL-DUP-96']),
      `upstream-cards:${pendingRow.id}`
    );
    await ctx.db
      .update(upstreamOrders)
      .set({ cardsJson: sealedDup })
      .where(eq(upstreamOrders.id, pendingRow.id));

    const receipt = await procureAfterSaleReplacementForTicket(ctx.env, {
      ticketId: ticket.id,
      quantity: 2,
      originUrl: 'https://shop.w96.test',
    });

    expect(receipt.status).toBe('orphan');
    expect(receipt.cards).toEqual([]);
    const [afterRow] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, pendingRow.id));
    expect(afterRow.status).toBe('orphan');
  });

  it('3. 会员回复已解决工单原子归档已完成换新锁；同订单存在他单在途换新时返回 409 冲突而非误报已关闭', async () => {
    const { orderNo, ticket } = await seedDeliveredOrderAndTicket('ORD-W96-REPLY-GUARD', 2, 'resolved');

    // 3a. 绑定一条已完成的换新记录
    const [doneRp] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId,
        sourceName: 'W96 Direct Upstream',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'item-w96',
        upstreamSpecId: 'spec-w96',
        quantity: 1,
        upstreamCost: 20,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const ok = await appendMemberTicketReply(ctx.db, ticket.id, userId, 0, 'W96 Buyer', '第二件也异常');
    expect(ok).toBe(true);

    const [ticketAfter] = await ctx.db.select().from(supportTickets).where(eq(supportTickets.id, ticket.id));
    expect(ticketAfter.status).toBe('open');
    const [doneRpAfter] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, doneRp.id));
    expect(doneRpAfter.replacementTicketId).toBeNull();

    // 3b. 将工单置回 resolved，同时同订单存在另一张已结单工单遗留的在途换新记录 -> 会员回复必须抛 409 冲突而非误报「已关闭」
    await ctx.db.update(supportTickets).set({ status: 'resolved' }).where(eq(supportTickets.id, ticket.id));

    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: `${orderNo}-RP-9999`,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo}-RP-9999`,
      sourceId,
      sourceName: 'W96 Direct Upstream',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'item-w96',
      upstreamSpecId: 'spec-w96',
      quantity: 1,
      upstreamCost: 20,
      status: 'pending',
      purpose: 'after_sale_replace',
      replacementTicketId: null,
      replacementOrderNo: orderNo,
    });

    const authUser = {
      id: userId,
      email: 'w96-buyer@example.test',
      display_name: 'W96 Buyer',
      role: 'user',
    } as Parameters<typeof replyMemberTicket>[1];
    const tenant = { isSubAgent: false, agentId: 0 } as Parameters<typeof replyMemberTicket>[2];

    await expect(
      replyMemberTicket(ctx.env, authUser, tenant, ticket.id, { content: '继续跟进' })
    ).rejects.toThrow('待确认的售后换新采购');
  });

  it('4. updateAdminTicketStatusRepo 重开已解决工单时校验状态跃迁并原子归档已完成换新锁', async () => {
    const { orderNo, ticket } = await seedDeliveredOrderAndTicket('ORD-W96-ADMIN-STATUS', 2, 'resolved');
    const [doneRp] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId,
        sourceName: 'W96 Direct Upstream',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'item-w96',
        upstreamSpecId: 'spec-w96',
        quantity: 1,
        upstreamCost: 20,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const outcome = await updateAdminTicketStatusRepo(ctx.db, ticket.id, 'admin_replied');
    expect(outcome).toBe('updated');

    const [ticketAfter] = await ctx.db.select().from(supportTickets).where(eq(supportTickets.id, ticket.id));
    expect(ticketAfter.status).toBe('admin_replied');
    const [rpAfter] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, doneRp.id));
    expect(rpAfter.replacementTicketId).toBeNull();
  });
});
