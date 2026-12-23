import { resolveOrderWarrantySnapshot } from '@shared/domain/warranty';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  orders,
  products,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { replyAdminTicketRepo, updateAdminTicketStatusRepo } from '../../worker/domains/admin/admin.ops.repo';
import { escalateAgentTicketRepo, replyAgentTicketRepo } from '../../worker/domains/agent/agent.ops.repo';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { deliverReplacementPurchase } from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import { sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 128：工单售后与自动质保换卡（质保快照防跨类型文案泄露、严格日历/UTC 校验、多行卡密同批重复隔离与工单并发结单自愈）', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    ctx = createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 质保快照严防跨类型商品文案泄露，并拒绝非法公历滚转与无时区时间戳漂移', () => {
    const frozenNone = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'none',
        orderWarrantyDays: 0,
        orderWarrantySummary: '',
        orderCreatedAt: '2026-06-15 12:00:00',
        prodWarrantyType: 'full_period',
        prodWarrantyDays: 30,
        prodWarrantySummary: '30 天全周期包换（后续商品新增文案）',
      },
      Date.parse('2026-06-16T12:00:00Z')
    );
    expect(frozenNone.warranty_type).toBe('none');
    expect(frozenNone.in_warranty).toBe(false);
    expect(frozenNone.warranty_summary).not.toContain('30 天全周期包换');
    expect(frozenNone.warranty_summary).toContain('无售后质保');

    const febInvalid = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'days',
        orderWarrantyDays: 7,
        orderCreatedAt: '2026-02-31 12:00:00',
      },
      Date.parse('2026-03-04T00:00:00Z')
    );
    expect(febInvalid.status).toBe('not_started');
    expect(febInvalid.in_warranty).toBe(false);
    expect(febInvalid.expires_at).toBeNull();

    const aprInvalid = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'first_login',
        orderWarrantyDays: 24,
        orderDeliveredAt: '2026-04-31T08:00:00Z',
      },
      Date.parse('2026-05-01T10:00:00Z')
    );
    expect(aprInvalid.status).toBe('not_started');
    expect(aprInvalid.in_warranty).toBe(false);

    const naiveIso = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'days',
        orderWarrantyDays: 3,
        orderCreatedAt: '2026-06-15T12:00:00',
      },
      Date.parse('2026-06-18T11:59:59Z')
    );
    const fractionalSql = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'days',
        orderWarrantyDays: 3,
        orderCreatedAt: '2026-06-15 12:00:00.000',
      },
      Date.parse('2026-06-18T11:59:59Z')
    );
    expect(naiveIso.in_warranty).toBe(true);
    expect(naiveIso.expires_at).toBe('2026-06-18 12:00');
    expect(fractionalSql.expires_at).toBe('2026-06-18 12:00');
  });

  it('2. 上游多行换新卡密同批子行凭证重复时，deliverReplacementPurchase 立即拦截并封存至 orphan', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'buyer-w128-dup@example.com',
        passwordHash: 'hashed',
        displayName: 'BuyerDup',
        role: 'user',
        balance: 0,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: 1,
        slug: 'prod-w128-dup',
        title: 'W128 Multi-Line Replacement',
        basePrice: 50,
        warrantyType: 'days',
        warrantyDays: 30,
      })
      .returning();

    const orderNo = 'ORD-W128-MULTILINE-DUP';
    const origPayload = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-ACCT-1\nORIG-ACCT-2');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W128-DUP',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      contactEmail: buyer.email,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: origPayload,
      warrantyType: 'days',
      warrantyDays: 30,
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W128-DUP',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '换新测试',
        status: 'open',
      })
      .returning();

    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'Real Upstream W128',
        adapterType: 'yiciyuan',
        baseUrl: 'https://up.example.com',
        status: 'active',
      })
      .returning();

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: src.id,
        sourceName: src.name,
        productId: prod.id,
        specId: 'default',
        quantity: 2,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    const outcome = await deliverReplacementPurchase(
      ctx.env,
      upOrder,
      ['ACCT-A\nSHARED-KEY-777', 'ACCT-B\nSHARED-KEY-777'],
      'UP-W128-DUP-001',
      40,
      'https://main.example.com'
    );
    expect(outcome).toBe('orphan');

    const [reloadedUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(reloadedUp.status).toBe('orphan');
    expect(reloadedUp.errorMessage).toContain('重复卡密');

    const [reloadedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(reloadedOrder.deliveredPayload).toBe(origPayload);

    const [reloadedTicket] = await ctx.db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.id, ticket.id));
    expect(reloadedTicket.status).toBe('open');
  });

  it('3. 总控与分站回复/变更/升级工单在并发 resolved 结单瞬间通过 CAS 自愈重开并归档已完成换新锁', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'buyer-w128-cas@example.com',
        passwordHash: 'hashed',
        displayName: 'BuyerCas',
        role: 'user',
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: 1,
        slug: 'prod-w128-cas',
        title: 'W128 CAS Ticket Product',
        basePrice: 30,
      })
      .returning();

    const orderNo = 'ORD-W128-CAS';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W128-CAS',
      userId: buyer.id,
      agentId: 7,
      productOwnerAgentId: 0,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认',
      quantity: 2,
      unitPrice: 30,
      totalAmount: 60,
      contactEmail: buyer.email,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: 'CARD-1\nCARD-2',
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W128-CAS',
        siteAgentId: 7,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '二次换新跟进',
        status: 'resolved',
      })
      .returning();

    const [doneReplace] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: prod.id,
        specId: 'default',
        quantity: 1,
        upstreamCost: 0,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    // 分站回复已解决工单 -> 归档上一轮换新锁并重开为 agent_replied
    const agentReply = await replyAgentTicketRepo(
      ctx.db,
      ticket.id,
      7,
      '测试分站 站长',
      '收到，已为您继续核查第二件',
      'agent_replied'
    );
    expect(agentReply.outcome).toBe('updated');
    expect(agentReply.status).toBe('agent_replied');

    const [archived1] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, doneReplace.id));
    expect(archived1.replacementTicketId).toBeNull();
    expect(archived1.replacementOrderNo).toBe(orderNo);

    // 模拟新一轮换新已结单，总控回复并重开
    await ctx.db.update(supportTickets).set({ status: 'resolved' }).where(eq(supportTickets.id, ticket.id));
    await ctx.db
      .update(upstreamOrders)
      .set({ replacementTicketId: ticket.id })
      .where(eq(upstreamOrders.id, doneReplace.id));

    const adminReply = await replyAdminTicketRepo(ctx.db, ticket.id, '总控补充跟进', 'admin_replied');
    expect(adminReply).toBe('updated');
    const [archived2] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, doneReplace.id));
    expect(archived2.replacementTicketId).toBeNull();

    // 分站对已解决工单升级转交总控 -> 同样归档已完成换新锁
    await ctx.db.update(supportTickets).set({ status: 'resolved' }).where(eq(supportTickets.id, ticket.id));
    await ctx.db
      .update(upstreamOrders)
      .set({ replacementTicketId: ticket.id })
      .where(eq(upstreamOrders.id, doneReplace.id));

    const escalated = await escalateAgentTicketRepo(ctx.db, ticket.id, 7, '需要总控复核第二张卡密');
    expect(escalated).toBe('escalated');
    const [archived3] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, doneReplace.id));
    expect(archived3.replacementTicketId).toBeNull();

    // 总控将已关闭工单重开为 open -> 归档已完成换新锁
    await ctx.db.update(supportTickets).set({ status: 'closed' }).where(eq(supportTickets.id, ticket.id));
    await ctx.db
      .update(upstreamOrders)
      .set({ replacementTicketId: ticket.id })
      .where(eq(upstreamOrders.id, doneReplace.id));

    const reopened = await updateAdminTicketStatusRepo(ctx.db, ticket.id, 'open');
    expect(reopened).toBe('updated');
    const [archived4] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, doneReplace.id));
    expect(archived4.replacementTicketId).toBeNull();
  });

  it('4. 会员工单回复遇关联订单无退款记录但并发转为 cancelled 时，精准报错订单状态变更而非误报换新在途', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'buyer-w128-reply@example.com',
        passwordHash: 'hashed',
        displayName: 'BuyerReply',
        role: 'user',
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: 1,
        slug: 'prod-w128-reply',
        title: 'W128 Reply Guard Product',
        basePrice: 20,
      })
      .returning();

    const orderNo = 'ORD-W128-CANCELLED';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W128-CANCELLED',
      userId: buyer.id,
      agentId: 0,
      productOwnerAgentId: 0,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      contactEmail: buyer.email,
      paymentMethod: 'balance',
      status: 'cancelled',
      deliveredPayload: '',
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W128-CANCELLED',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo,
        category: 'after_sale',
        subject: '售后咨询',
        status: 'open',
      })
      .returning();

    const token = await issueAuthSession(ctx.db, ctx.env, buyer);
    const res = await ctx.jsonRequest<{ error?: string }>(`/api/account/tickets/${ticket.id}/reply`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content: '请问这张订单还能处理吗？' }),
    });
    expect(res.status).toBe(409);
    expect(res.data.error).toContain('状态已并发变更');
    expect(res.data.error).not.toContain('待确认的售后换新采购');
  });
});
