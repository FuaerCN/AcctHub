import { evaluateOrderWarranty } from '@shared/index';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  products,
  productUpstreamBindings,
  supportTickets,
  tenantDomains,
  ticketMessages,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 5 对抗回归：工单售后准入、质保边界、跨工单换卡上限与 CAS 原子状态机', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. 自动质保换卡过保硬拦截 + 跨多工单累计换卡数量上限防无限薅羊毛', async () => {
    const transport = vi.fn(async () =>
      Response.json({ order_no: 'UP-REP-01', status: 'delivered', cards: ['NEW-CARD-01'], actual_cost: 5 })
    );
    vi.stubGlobal('fetch', transport);

    await ctx.db.insert(upstreamSources).values({
      id: 10,
      name: 'W5供应商',
      baseUrl: 'https://supplier-w5.test',
      adapterType: 'accthub_v1',
    });
    await ctx.db.insert(productUpstreamBindings).values({
      productId: 501,
      specId: 'default',
      sourceId: 10,
      upstreamItemId: '501',
      cachedStock: 10,
      cachedCost: 5,
    });

    // 1.1 已过质保期订单（7天质保，30天前创建）严禁自动换卡
    const expiredCreated = new Date(Date.now() - 30 * 86_400_000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-EXPIRED-W5',
      contactEmail: 'w5-exp@example.test',
      productId: 501,
      productTitle: '过期质保商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'OLD-CARD',
      warrantyType: 'days',
      warrantyDays: 7,
      createdAt: expiredCreated,
    });
    const [expTicket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-EXP-W5',
        orderNo: 'ORD-EXPIRED-W5',
        contactEmail: 'w5-exp@example.test',
        category: 'after_sale',
        subject: '过期申请换卡',
        status: 'open',
      })
      .returning();

    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: expTicket.id,
        originUrl: 'http://localhost',
      })
    ).rejects.toThrow('已过质保期');
    expect(transport).toHaveBeenCalledTimes(0);

    // 1.2 在保订单（quantity = 1）：工单 #1 换新 1 张成功后，同一订单的工单 #2 再次换新必须被累计上限拦截
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-CAP-W5',
      contactEmail: 'w5-cap@example.test',
      productId: 501,
      productTitle: '单件质保商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'ORIG-CAP-CARD',
      warrantyType: 'full_period',
      warrantyDays: 30,
    });
    const [tk1, tk2] = await ctx.db
      .insert(supportTickets)
      .values([
        {
          ticketNo: 'TK-CAP-1',
          orderNo: 'ORD-CAP-W5',
          contactEmail: 'w5-cap@example.test',
          category: 'after_sale',
          subject: '第一次换卡',
          status: 'open',
        },
        {
          ticketNo: 'TK-CAP-2',
          orderNo: 'ORD-CAP-W5',
          contactEmail: 'w5-cap@example.test',
          category: 'after_sale',
          subject: '第二次超额换卡',
          status: 'open',
        },
      ])
      .returning();

    const first = await procureAfterSaleReplacementForTicket(ctx.env, {
      ticketId: tk1.id,
      originUrl: 'http://localhost',
    });
    expect(first.status).toBe('delivered');
    expect(transport).toHaveBeenCalledTimes(1);

    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: tk2.id,
        originUrl: 'http://localhost',
      })
    ).rejects.toThrow('累计换新数量已达上限');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('2. 缺失起算时间不误判永久在保 + 订单缺省质保回退商品 first_login 正确按 deliveredAt 起算', async () => {
    expect(evaluateOrderWarranty('', { warranty_type: 'days', warranty_days: 7 })).toMatchObject({
      in_warranty: false,
      status: 'not_started',
      expires_at: null,
    });
    expect(evaluateOrderWarranty(null, { warranty_type: 'full_period', warranty_days: 30 })).toMatchObject({
      in_warranty: false,
      status: 'not_started',
      expires_at: null,
    });

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w5-fl@example.com', password: 'Password123!' }),
    });
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w5g', name: 'W5', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w5c', name: 'W5C', sortOrder: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w5-first-login',
        title: '首登2小时商品',
        basePrice: 10,
        warrantyType: 'first_login',
        warrantyDays: 2,
        isActive: 1,
      })
      .returning();

    // 订单本身 warrantyType 为空（回退商品 first_login），deliveredAt 在 5 小时前 -> 必须判定已过期
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-FL-FALLBACK',
      userId: reg.data.user.id,
      contactEmail: 'w5-fl@example.com',
      productId: prod.id,
      productTitle: prod.title,
      unitPrice: 10,
      totalAmount: 10,
      status: 'delivered',
      deliveredPayload: 'FL-CARD',
      deliveredAt: fiveHoursAgo,
      warrantyType: '',
      warrantyDays: 2,
    });

    const tk = await ctx.jsonRequest<{ warranty: { status: string; in_warranty: boolean } }>(
      '/api/account/tickets',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          category: 'after_sale',
          order_no: 'ORD-FL-FALLBACK',
          subject: '核对首登质保',
          content: '测试首登质保回退',
        }),
      }
    );
    expect(tk.status).toBe(200);
    expect(tk.data.warranty.status).toBe('expired');
    expect(tk.data.warranty.in_warranty).toBe(false);
  });

  it('3. 售后工单拦截未付款/过期/退款中订单 + 会员工单严格按 siteAgentId 租户隔离', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w5-owner@example.com', password: 'Password123!' }),
    });
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, reg.data.user.id));
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'w5t', name: 'W5T', levelRank: 1, minRecharge: 0, discountRate: 0.9 })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: reg.data.user.id,
        tierId: tier.id,
        slug: 'w5sub',
        brandName: 'W5Sub',
        apiKey: 'ak_w5sub',
        status: 'active',
      })
      .returning();
    await ctx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'w5sub.example.com',
      domainType: 'custom',
      isPrimary: 1,
      status: 'active',
      sslStatus: 'active',
    });

    // 3.1 pending_payment / expired / refunding 订单禁止发起 after_sale 工单
    for (const st of ['pending_payment', 'expired', 'refunding'] as const) {
      await ctx.db.insert(orders).values({
        orderNo: `ORD-BLK-${st}`,
        userId: reg.data.user.id,
        contactEmail: 'w5-owner@example.com',
        productId: 1,
        productTitle: '测试商品',
        unitPrice: 10,
        totalAmount: 10,
        status: st,
      });
      const denied = await ctx.jsonRequest('/api/account/tickets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          category: 'after_sale',
          order_no: `ORD-BLK-${st}`,
          subject: '非法售后',
          content: '未付款订单测试',
        }),
      });
      expect(denied.status).toBe(400);
    }

    // 3.2 店主在主站和分站各有一张工单：分站仅可见/操作分站工单，不会串站泄露或关闭主站工单
    const mainTk = await ctx.jsonRequest<{ id: number }>('/api/account/tickets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ category: 'other', subject: '主站工单', content: '主站内容' }),
    });
    expect(mainTk.status).toBe(200);

    const subTk = await ctx.jsonRequest<{ id: number }>('https://w5sub.example.com/api/account/tickets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ category: 'other', subject: '分站工单', content: '分站内容' }),
    });
    expect(subTk.status).toBe(200);

    const subList = await ctx.jsonRequest<{ tickets: Array<{ id: number }> }>(
      'https://w5sub.example.com/api/account/tickets',
      { headers: { Authorization: `Bearer ${reg.data.token}` } }
    );
    expect(subList.data.tickets.map((t) => t.id)).toEqual([subTk.data.id]);

    const crossDetail = await ctx.jsonRequest(
      `https://w5sub.example.com/api/account/tickets/${mainTk.data.id}`,
      { headers: { Authorization: `Bearer ${reg.data.token}` } }
    );
    expect(crossDetail.status).toBe(404);

    const crossClose = await ctx.jsonRequest(
      `https://w5sub.example.com/api/account/tickets/${mainTk.data.id}/close`,
      { method: 'POST', headers: { Authorization: `Bearer ${reg.data.token}` } }
    );
    expect(crossClose.status).toBe(404);
  });

  it('4. 分站与总控工单回复/升级/状态变更 CAS 原子闭环：防重复升级、防 404 静默成功与防已关工单复活', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w5-cas@example.com', password: 'Password123!' }),
    });
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, reg.data.user.id));
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'w5c', name: 'W5C', levelRank: 1, minRecharge: 0, discountRate: 0.9 })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: reg.data.user.id,
        tierId: tier.id,
        slug: 'w5cas',
        brandName: 'W5Cas',
        apiKey: 'ak_w5cas',
        status: 'active',
      })
      .returning();

    const [tk] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-CAS-1',
        siteAgentId: agent.id,
        userId: reg.data.user.id,
        contactEmail: 'w5-cas@example.com',
        category: 'general',
        subject: 'CAS 测试工单',
        status: 'open',
      })
      .returning();

    const subHost = `http://${agent.slug}.localhost`;
    const esc1 = await ctx.jsonRequest(`${subHost}/api/agent/tickets/${tk.id}/escalate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ note: '首次升级' }),
    });
    expect(esc1.status).toBe(200);

    // 重复升级被 409 拦截，且不会产生重复系统消息
    const esc2 = await ctx.jsonRequest(`${subHost}/api/agent/tickets/${tk.id}/escalate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ note: '二次重复升级' }),
    });
    expect(esc2.status).toBe(409);
    const msgs = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, tk.id));
    expect(msgs).toHaveLength(1);

    // 总控更新不存在工单状态必须返回 404
    const missingStatus = await ctx.jsonRequest('/api/admin/tickets/999999/status', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'closed' }),
    });
    expect(missingStatus.status).toBe(404);

    // 关闭工单后，分站与总控回复均被 400 拦截，不插入孤儿消息
    await ctx.jsonRequest(`/api/admin/tickets/${tk.id}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'closed' }),
    });
    const agentReplyClosed = await ctx.jsonRequest(`${subHost}/api/agent/tickets/${tk.id}/reply`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ content: '尝试复活工单' }),
    });
    expect(agentReplyClosed.status).toBe(400);

    const adminReplyClosed = await ctx.jsonRequest(`/api/admin/tickets/${tk.id}/reply`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ content: '管理员尝试回复已关工单' }),
    });
    expect(adminReplyClosed.status).toBe(400);
    const msgsAfter = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, tk.id));
    expect(msgsAfter).toHaveLength(1);
  });
});
