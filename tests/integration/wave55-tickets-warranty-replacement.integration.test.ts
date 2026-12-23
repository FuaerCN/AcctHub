import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  products,
  supportTickets,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { claimReplacementOrderRepo } from '../../worker/domains/upstream/upstream.replacement.repo';
import {
  deliverReplacementPurchase,
  procureAfterSaleReplacementForTicket,
} from '../../worker/domains/upstream/upstream.replacement.service';
import { readDeliveryPayload, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 55：异步换新样例卡密拦截、同源上游单号冲突隔离、无货源不误拆已结换新锁及分站私有商品 SQL 边界（子域 #4）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function seedBase(
    appCtx: TestAppContext,
    opts?: { quantity?: number; productOwnerAgentId?: number }
  ) {
    const qty = opts?.quantity ?? 1;
    const ownerAgentId = opts?.productOwnerAgentId ?? 0;

    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: 'w55-grp', name: 'Wave55 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w55-cat', name: 'Wave55 分类', sortOrder: 1 })
      .returning();
    const [prod] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId,
        slug: `w55-prod-${ownerAgentId}`,
        title: 'Wave55 质保商品',
        basePrice: 50,
        costPrice: 15,
        stockMode: 'cards',
        deliveryType: 'auto',
        warrantyType: 'days',
        warrantyDays: 30,
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 50 }]),
        isActive: 1,
      })
      .returning();

    const [source] = await appCtx.db
      .insert(upstreamSources)
      .values({
        name: 'Wave55 Real Generic Source',
        adapterType: 'generic_json',
        baseUrl: 'https://upstream-w55.example.test',
        status: 'active',
      })
      .returning();

    const orderNo = `ORD-W55-${ownerAgentId}-${qty}`;
    const sealed = await sealDeliveryPayload(appCtx.env, orderNo, 'ORIG-REAL-KEY-9001');
    const [order] = await appCtx.db
      .insert(orders)
      .values({
        orderNo,
        publicOrderNo: `PUB-${orderNo}`,
        agentId: 0,
        productOwnerAgentId: ownerAgentId,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'default',
        specName: '标准版',
        quantity: qty,
        unitPrice: 50,
        totalAmount: 50 * qty,
        paymentMethod: 'balance',
        contactEmail: 'buyer-w55@example.test',
        status: 'delivered',
        deliveredPayload: sealed,
        warrantyType: 'days',
        warrantyDays: 30,
      })
      .returning();

    const [ticket] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: `TK-W55-${ownerAgentId}-${qty}`,
        siteAgentId: 0,
        userId: null,
        contactEmail: 'buyer-w55@example.test',
        orderNo: order.orderNo,
        category: 'after_sale',
        subject: 'Wave55 售后换新测试',
        status: 'open',
      })
      .returning();

    return { prod, source, order, ticket };
  }

  it('1. 异步 Webhook/轮询路径 deliverReplacementPurchase 收到真实上游返回的内置演示样例卡密时封存至 orphan 且不污染买家订单', async () => {
    ctx = createTestApp();
    const { prod, source, order, ticket } = await seedBase(ctx);

    const pendingRow = await claimReplacementOrderRepo(
      ctx.db,
      {
        localOrderNo: `${order.orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${order.orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId: prod.id,
        specId: 'default',
        upstreamItemId: 'item-w55',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 12,
        purpose: 'after_sale_replace',
        status: 'pending',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
      },
      order.quantity
    );
    expect(pendingRow).not.toBeNull();
    if (!pendingRow) return;

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      pendingRow,
      ['vip.demo01@accthub.mail----Pass!9999----2FA:JBSWY3DPEHPK3PXP'],
      'UP-W55-SAMPLE-001',
      12,
      'https://main.example.test'
    );
    expect(outcome).toBe('orphan');

    const [updatedUp] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, pendingRow.id));
    expect(updatedUp?.status).toBe('orphan');
    expect(updatedUp?.errorMessage).toContain('样例卡密');

    const [updatedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, order.orderNo));
    const plain = await readDeliveryPayload(ctx.env, order.orderNo, updatedOrder?.deliveredPayload || '');
    expect(plain).toBe('ORIG-REAL-KEY-9001');

    const [updatedTicket] = await ctx.db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.id, ticket.id));
    expect(updatedTicket?.status).toBe('open');
  });

  it('2. 换新交付收到同源已被其他采购单占用的 upstreamOrderNo 时转 orphan 隔离且不写入冲突单号', async () => {
    ctx = createTestApp();
    const { prod, source, order, ticket } = await seedBase(ctx);

    // 预置同源历史采购记录占用 UP-W55-COLLIDE-777
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: 'ORD-OTHER-HIST-001',
      attemptNo: 1,
      idempotencyOutTradeNo: 'ORD-OTHER-HIST-001-A1',
      sourceId: source.id,
      sourceName: source.name,
      productId: prod.id,
      specId: 'default',
      upstreamItemId: 'item-w55',
      upstreamSpecId: 'default',
      quantity: 1,
      upstreamOrderNo: 'UP-W55-COLLIDE-777',
      upstreamCost: 12,
      purpose: 'order_fulfill',
      status: 'succeeded',
    });

    const pendingRow = await claimReplacementOrderRepo(
      ctx.db,
      {
        localOrderNo: `${order.orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${order.orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId: prod.id,
        specId: 'default',
        upstreamItemId: 'item-w55',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 12,
        purpose: 'after_sale_replace',
        status: 'pending',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
      },
      order.quantity
    );
    expect(pendingRow).not.toBeNull();
    if (!pendingRow) return;

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      pendingRow,
      ['REAL-FRESH-KEY-8888'],
      'UP-W55-COLLIDE-777',
      12,
      'https://main.example.test'
    );
    expect(outcome).toBe('orphan');

    const [updatedUp] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, pendingRow.id));
    expect(updatedUp?.status).toBe('orphan');
    expect(updatedUp?.upstreamOrderNo).toBe('');
    expect(updatedUp?.errorMessage).toContain('UP-W55-COLLIDE-777');

    const [updatedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, order.orderNo));
    const plain = await readDeliveryPayload(ctx.env, order.orderNo, updatedOrder?.deliveredPayload || '');
    expect(plain).toBe('ORIG-REAL-KEY-9001');
  });

  it('3. 重开售后工单发起新一轮换新但指定货源不可用（409）时，不提前解绑上一轮已成功换新记录的 replacementTicketId 锁', async () => {
    ctx = createTestApp();
    const { prod, source, order, ticket } = await seedBase(ctx, { quantity: 2 });

    const [priorSucceeded] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${order.orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${order.orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId: prod.id,
        specId: 'default',
        upstreamItemId: 'item-w55',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamOrderNo: 'UP-W55-PRIOR-OK',
        upstreamCost: 12,
        purpose: 'after_sale_replace',
        status: 'succeeded',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
      })
      .returning();

    // 工单处于 open（模拟重开），但指定了一个没有绑定的 specificSourceId，应抛 409 且保留原锁
    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: ticket.id,
        quantity: 1,
        specificSourceId: source.id,
        originUrl: 'https://main.example.test',
      })
    ).rejects.toThrow('原规格暂时没有可换新的货源');

    const [afterPrior] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, priorSucceeded.id));
    expect(afterPrior?.replacementTicketId).toBe(ticket.id);
  });

  it('4. 分站私有商品订单（product_owner_agent_id > 0）在 SQL 锁单层与异步交付层均被强制拒绝', async () => {
    ctx = createTestApp();
    const { prod, source, order, ticket } = await seedBase(ctx, { productOwnerAgentId: 42 });

    // SQL 锁单层应直接拒绝返回 null
    const claimed = await claimReplacementOrderRepo(
      ctx.db,
      {
        localOrderNo: `${order.orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${order.orderNo}-RP-${ticket.id}`,
        sourceId: source.id,
        sourceName: source.name,
        productId: prod.id,
        specId: 'default',
        upstreamItemId: 'item-w55',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 12,
        purpose: 'after_sale_replace',
        status: 'pending',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
      },
      order.quantity
    );
    expect(claimed).toBeNull();

    // 即使存在遗留 pending 行，deliverReplacementPurchase 也会强制转 orphan 且不修改原订单
    const [stray] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${order.orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${order.orderNo}-RP-${ticket.id}-STRAY`,
        sourceId: source.id,
        sourceName: source.name,
        productId: prod.id,
        specId: 'default',
        upstreamItemId: 'item-w55',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 12,
        purpose: 'after_sale_replace',
        status: 'pending',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      stray,
      ['PRIVATE-PROD-SHOULD-NOT-DELIVER'],
      'UP-W55-PRIV-001',
      12,
      'https://main.example.test'
    );
    expect(outcome).toBe('orphan');

    const [updatedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, order.orderNo));
    const plain = await readDeliveryPayload(ctx.env, order.orderNo, updatedOrder?.deliveredPayload || '');
    expect(plain).toBe('ORIG-REAL-KEY-9001');
  });
});
