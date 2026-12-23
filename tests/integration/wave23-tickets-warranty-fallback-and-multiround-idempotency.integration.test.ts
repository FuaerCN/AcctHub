import { resolveOrderWarrantySnapshot } from '@shared/index';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditLogs,
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  paymentIntents,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  ticketMessages,
  upstreamOrders,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { importInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { processOrderRefund } from '../../worker/domains/refund/refund.service';
import { sumActiveReplacementQuantityByOrderRepo } from '../../worker/domains/upstream/upstream.replacement.repo';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload, sealDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 23：工单售后并发申诉互斥、自动质保换卡多级库存耗尽回退与多轮并发换卡 CAS 幂等边界', () => {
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

  async function seedBaseCatalog(appCtx: TestAppContext) {
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: 'w23-grp', name: 'Wave23 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w23-cat', name: 'Wave23 分类', sortOrder: 1 })
      .returning();
    const [warrantyProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w23-warranty-cards',
        title: 'Wave23 多轮质保卡密商品',
        basePrice: 60,
        costPrice: 18,
        stockMode: 'cards',
        deliveryType: 'auto',
        warrantyType: 'days',
        warrantyDays: 30,
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 60 }]),
        isActive: 1,
      })
      .returning();
    return { catId: cat.id, warrantyProd };
  }

  async function seedPaidBuyer(appCtx: TestAppContext, email: string, balance = 300) {
    const [buyer] = await appCtx.db
      .insert(users)
      .values({
        email,
        displayName: email.split('@')[0] || 'W23Buyer',
        passwordHash: await hashPassword('BuyerPass123!'),
        role: 'user',
        balance,
      })
      .returning();
    if (balance > 0) {
      await appCtx.db.insert(walletTransactions).values({
        userId: buyer.id,
        type: 'recharge',
        amount: balance,
        balanceAfter: balance,
        refNo: `SEED-${buyer.id}`,
        note: 'Wave23 测试初始充值',
      });
    }
    const login = await appCtx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'BuyerPass123!' }),
    });
    expect(login.status).toBe(200);
    return { buyer, authHeader: { Authorization: `Bearer ${login.data.token}` } };
  }

  it('1. 工单售后高并发申诉原子唯一准入、在途在线退款锁阻断、多轮已结工单防复活碰撞与质保 0 值回退修复', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { catId, warrantyProd } = await seedBaseCatalog(appCtx);
    const { buyer, authHeader } = await seedPaidBuyer(appCtx, 'w23-tk-race@example.test', 200);

    // 同一已交付订单并发提交 8 张 after_sale 售后工单：SQL 写锁内仅放行 1 张（200），其余 7 张返回 409 且零孤儿消息
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W23-TK-RACE',
      publicOrderNo: 'AHQ-00000000000000000000000000000231',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 2,
      unitPrice: 60,
      totalAmount: 120,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W23-TK-RACE', 'ORIG-A\nORIG-B'),
      warrantyType: 'days',
      warrantyDays: 30,
    });

    const concTicketResponses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        appCtx.jsonRequest<{ id?: number; ticket_no?: string; error?: string }>('/api/account/tickets', {
          method: 'POST',
          headers: authHeader,
          body: JSON.stringify({
            order_no: 'ORD-W23-TK-RACE',
            category: 'after_sale',
            subject: `并发售后工单请求 #${idx + 1}`,
            content: '第一个子账号无法登录，请协助核查质保换新。',
          }),
        })
      )
    );
    const okTickets = concTicketResponses.filter((r) => r.status === 200);
    const conflictTickets = concTicketResponses.filter((r) => r.status === 409);
    expect(okTickets).toHaveLength(1);
    expect(conflictTickets).toHaveLength(7);

    const dbTicketsAfterRace = await appCtx.db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.orderNo, 'ORD-W23-TK-RACE'));
    expect(dbTicketsAfterRace).toHaveLength(1);
    const tk1Id = dbTicketsAfterRace[0].id;
    const tk1Msgs = await appCtx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, tk1Id));
    expect(tk1Msgs).toHaveLength(1);

    // 多轮工单防复活碰撞：第 1 轮工单结单（resolved）后，买家合法开启第 2 轮工单；此时买家回复第 1 轮工单或管理员将其改回 open 均返回 409
    const markResolved = await appCtx.jsonRequest(`/api/admin/tickets/${tk1Id}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(markResolved.status).toBe(200);

    const statusAudits = await appCtx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'ticket.status_update'));
    expect(statusAudits).toHaveLength(1);

    const tk2Res = await appCtx.jsonRequest<{ id: number; ticket_no: string }>('/api/account/tickets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        order_no: 'ORD-W23-TK-RACE',
        category: 'after_sale',
        subject: '第二轮售后：第 2 张卡掉订阅',
        content: '第 2 张账号也需要换新。',
      }),
    });
    expect(tk2Res.status).toBe(200);

    const reopenByBuyerReply = await appCtx.jsonRequest(`/api/account/tickets/${tk1Id}/reply`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ content: '尝试通过旧工单回复同时复活第二张活跃单' }),
    });
    expect(reopenByBuyerReply.status).toBe(409);

    const reopenByAdminStatus = await appCtx.jsonRequest(`/api/admin/tickets/${tk1Id}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'open' }),
    });
    expect(reopenByAdminStatus.status).toBe(409);

    // 在途在线退款（orders.status 仍为 delivered，但 order_refunds 处于 manual_required）严禁新建或追加回复售后工单
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W23-ONLINE-REFUNDING',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      paymentMethod: 'alipay_f2f',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W23-ONLINE-REFUNDING', 'ONLINE-CARD-1'),
    });
    await appCtx.db.insert(orderRefunds).values({
      orderNo: 'ORD-W23-ONLINE-REFUNDING',
      operationId: crypto.randomUUID(),
      siteAgentId: 0,
      mode: 'manual',
      route: 'original_payment',
      status: 'manual_required',
      provider: 'alipay_f2f',
      originalPayment: 'ALIPAY-TR-W23-01',
      currency: 'CNY',
      amount: 60,
      amountCny: 60,
    });

    const refundingTicketRes = await appCtx.jsonRequest('/api/account/tickets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        order_no: 'ORD-W23-ONLINE-REFUNDING',
        category: 'after_sale',
        subject: '趁在线退款在途申请白嫖换新',
        content: '试图在退款期间再换一张新卡。',
      }),
    });
    expect(refundingTicketRes.status).toBe(409);

    // 订单快照 warrantyType='' 且 warrantyDays=0 时，须回退商品首登 2 小时配置（4 小时前交付判为 expired，而非误扩为 24 小时）
    const fourHoursAgo = new Date(Date.now() - 4 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    const snapStatus = resolveOrderWarrantySnapshot({
      orderWarrantyType: '',
      orderWarrantyDays: 0,
      orderDeliveredAt: fourHoursAgo,
      prodWarrantyType: 'first_login',
      prodWarrantyDays: 2,
    });
    expect(snapStatus.warranty_type).toBe('first_login');
    expect(snapStatus.warranty_days).toBe(2);
    expect(snapStatus.in_warranty).toBe(false);
    expect(snapStatus.status).toBe('expired');

    const [flProd] = await appCtx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'w23-fl-2h',
        title: 'Wave23 首登 2 小时商品',
        basePrice: 20,
        warrantyType: 'first_login',
        warrantyDays: 2,
        isActive: 1,
      })
      .returning();
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W23-FL-ZERO',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: flProd.id,
      productTitle: flProd.title,
      unitPrice: 20,
      totalAmount: 20,
      status: 'delivered',
      deliveredPayload: 'FL-ZERO-CARD',
      deliveredAt: fourHoursAgo,
      warrantyType: '',
      warrantyDays: 0,
    });
    const flTicket = await appCtx.jsonRequest<{ warranty: { status: string; warranty_days: number } }>(
      '/api/account/tickets',
      {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify({
          order_no: 'ORD-W23-FL-ZERO',
          category: 'after_sale',
          subject: '首登 0 值回退核验',
          content: '核验订单 warrantyDays=0 时不覆盖商品 2h 配置。',
        }),
      }
    );
    expect(flTicket.status).toBe(200);
    expect(flTicket.data.warranty.warranty_days).toBe(2);
    expect(flTicket.data.warranty.status).toBe('expired');
  });

  it('2. 自动质保换卡库存耗尽多级回退：主源失败切备源、双上游售罄回退本地非循环卡密库（过滤循环卡/重复卡）、补货解锁重试与真实源演示卡 orphan 拦截', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const adminAuth = await appCtx.adminHeaders();
    const { warrantyProd } = await seedBaseCatalog(appCtx);
    const { buyer } = await seedPaidBuyer(appCtx, 'w23-fallback@example.test', 300);

    // 导入 1 张原始已售卡密绑定给订单，确保后续退款与库存计数精确闭环
    await importInventoryCredentials(appCtx.env, warrantyProd.id, 'default', [
      'ORIG-SOLD-CARD-1',
      'ORIG-SOLD-CARD-2',
      'ORIG-SOLD-CARD-3',
    ]);
    await appCtx.db
      .update(productCards)
      .set({ status: 'sold', orderNo: 'ORD-W23-FALLBACK' })
      .where(eq(productCards.productId, warrantyProd.id));
    await appCtx.db.update(products).set({ salesCount: 3 }).where(eq(products.id, warrantyProd.id));

    await appCtx.db.update(users).set({ balance: 120 }).where(eq(users.id, buyer.id));
    await appCtx.db.insert(walletTransactions).values({
      userId: buyer.id,
      type: 'purchase',
      amount: -180,
      balanceAfter: 120,
      refNo: 'ORD-W23-FALLBACK',
      note: '购买 Wave23 多轮质保卡密商品 ×3',
    });
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W23-FALLBACK',
      publicOrderNo: 'AHQ-00000000000000000000000000000232',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 3,
      unitPrice: 60,
      totalAmount: 180,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(
        appCtx.env,
        'ORD-W23-FALLBACK',
        'ORIG-SOLD-CARD-1\nORIG-SOLD-CARD-2\nORIG-SOLD-CARD-3'
      ),
      warrantyType: 'days',
      warrantyDays: 30,
    });

    const explicitRejectMapping = JSON.stringify({
      not_accepted_path: 'code',
      not_accepted_values: ['OUT_OF_STOCK'],
    });
    await appCtx.db.insert(upstreamSources).values([
      {
        id: 231,
        name: 'W23主上游源A',
        baseUrl: 'https://up-a.w23.test',
        adapterType: 'accthub_v1',
        responseMappingJson: explicitRejectMapping,
      },
      {
        id: 232,
        name: 'W23备上游源B',
        baseUrl: 'https://up-b.w23.test',
        adapterType: 'accthub_v1',
        responseMappingJson: explicitRejectMapping,
      },
    ]);
    await appCtx.db.insert(productUpstreamBindings).values([
      {
        productId: warrantyProd.id,
        specId: 'default',
        sourceId: 231,
        upstreamItemId: 'ITEM-A',
        priority: 1,
        cachedStock: 5,
        cachedCost: 15,
      },
      {
        productId: warrantyProd.id,
        specId: 'default',
        sourceId: 232,
        upstreamItemId: 'ITEM-B',
        priority: 10,
        cachedStock: 5,
        cachedCost: 19,
      },
    ]);

    const [tkRound1] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W23-R1',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W23-FALLBACK',
        category: 'after_sale',
        subject: '第 1 轮换卡：主源售罄切备源',
        status: 'open',
      })
      .returning();

    // quantity: 0 须被 400 拦截，不得被三元表达式隐式篡改为 1
    const zeroQtyRes = await appCtx.jsonRequest(
      `/api/admin/upstreams/tickets/${tkRound1.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 0 }),
      }
    );
    expect(zeroQtyRes.status).toBe(400);

    let sourceACalls = 0;
    let sourceBCalls = 0;
    let sourceBMode: 'ok' | 'fail' | 'sample' = 'ok';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('up-a.w23.test')) {
          sourceACalls += 1;
          return Response.json({ code: 'OUT_OF_STOCK', msg: '主源实时库存已耗尽' });
        }
        if (url.includes('up-b.w23.test')) {
          sourceBCalls += 1;
          if (sourceBMode === 'fail') {
            return Response.json({ code: 'OUT_OF_STOCK', msg: '备源实时库存也已耗尽' });
          }
          if (sourceBMode === 'sample') {
            return Response.json({
              order_no: 'UP-B-SAMPLE-99',
              status: 'delivered',
              cards: ['vip.demo1@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP'],
              actual_cost: 19,
            });
          }
          return Response.json({
            order_no: `UP-B-OK-${sourceBCalls}`,
            status: 'delivered',
            cards: [`UP-B-REPLACED-CARD-${sourceBCalls}`],
            actual_cost: 19,
          });
        }
        return Response.json({ ok: true });
      })
    );

    // 第 1 轮：主源 A 失败 -> 同请求内无缝故障转移至备源 B 出卡，且幂等重放返回一致的 cards
    const r1Res = await appCtx.jsonRequest<{
      ok: boolean;
      status: string;
      cards: string[];
      upstreamSourceName: string;
      cost: number;
    }>(`/api/admin/upstreams/tickets/${tkRound1.id}/replace-via-upstream`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ quantity: 1 }),
    });
    expect(r1Res.status).toBe(200);
    expect(r1Res.data.status).toBe('delivered');
    expect(r1Res.data.cards).toEqual(['UP-B-REPLACED-CARD-1']);
    expect(r1Res.data.upstreamSourceName).toBe('W23备上游源B');
    expect(sourceACalls).toBe(1);
    expect(sourceBCalls).toBe(1);

    const r1Replay = await appCtx.jsonRequest<{ status: string; cards: string[] }>(
      `/api/admin/upstreams/tickets/${tkRound1.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r1Replay.status).toBe(200);
    expect(r1Replay.data.status).toBe('delivered');
    expect(r1Replay.data.cards).toEqual(['UP-B-REPLACED-CARD-1']);
    expect(sourceACalls).toBe(1);
    expect(sourceBCalls).toBe(1);

    // 校验审计日志与采购台账（失败尝试已释放 replacementTicketId，保留失败记录）
    const replaceAudits = await appCtx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'ticket.after_sale_replace'));
    expect(replaceAudits).toHaveLength(1);

    // 第 2 轮：主源 A + 备源 B 双双耗尽失败；本地若仅有循环卡密（isLoop=1）不予冒充换新且不锁死工单；补入非循环真卡后同工单重试通过
    sourceBMode = 'fail';
    await importInventoryCredentials(
      appCtx.env,
      warrantyProd.id,
      'default',
      ['SHARED-LOOP-CREDENTIAL-DO-NOT-CONSUME'],
      { isLoop: true }
    );

    const [tkRound2] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W23-R2',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W23-FALLBACK',
        category: 'after_sale',
        subject: '第 2 轮换卡：双上游售罄回退本地卡密库',
        status: 'open',
      })
      .returning();

    const r2Exhausted = await appCtx.jsonRequest(
      `/api/admin/upstreams/tickets/${tkRound2.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r2Exhausted.status).toBe(409);

    // 补入 1 张真实非循环本地卡密后，对同一张 tkRound2 工单直接重试换新 -> 自动回退本地卡密库成功
    await importInventoryCredentials(
      appCtx.env,
      warrantyProd.id,
      'default',
      ['LOCAL-FALLBACK-REAL-CARD-02'],
      {
        isLoop: false,
      }
    );
    const detailBeforeRetry = await appCtx.jsonRequest<{
      ticket: { order_info: { upstream_info: { has_bindings: boolean } } };
    }>(`/api/admin/tickets/${tkRound2.id}`, { headers: adminAuth });
    expect(detailBeforeRetry.data.ticket.order_info.upstream_info.has_bindings).toBe(true);

    const r2LocalOk = await appCtx.jsonRequest<{
      status: string;
      cards: string[];
      upstreamSourceName: string;
      cost: number;
    }>(`/api/admin/upstreams/tickets/${tkRound2.id}/replace-via-upstream`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ quantity: 1 }),
    });
    expect(r2LocalOk.status).toBe(200);
    expect(r2LocalOk.data.status).toBe('delivered');
    expect(r2LocalOk.data.cards).toEqual(['LOCAL-FALLBACK-REAL-CARD-02']);
    expect(r2LocalOk.data.upstreamSourceName).toBe('本地卡密库兜底');
    expect(r2LocalOk.data.cost).toBe(0);

    // 校验本地卡密兜底不虚增商品销量 salesCount（仍保持原单 3 件），也不虚增 upstreamCostTotal（仍为第 1 轮备源 19）
    const [prodAfterLocal] = await appCtx.db.select().from(products).where(eq(products.id, warrantyProd.id));
    expect(prodAfterLocal.salesCount).toBe(3);
    const [orderAfterR2] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W23-FALLBACK'));
    expect(orderAfterR2.upstreamCostTotal).toBe(19);

    // 第 3 轮：非沙盒真实上游同步返回内置演示样例卡密 -> 拦截为 orphan，不会污染买家交付内容
    sourceBMode = 'sample';
    const [tkRound3] = await appCtx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W23-R3-SAMPLE',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: 'ORD-W23-FALLBACK',
        category: 'after_sale',
        subject: '第 3 轮换卡：上游异常返回演示样例卡',
        status: 'open',
      })
      .returning();

    const r3SampleRes = await appCtx.jsonRequest<{ status: string; cards: string[] }>(
      `/api/admin/upstreams/tickets/${tkRound3.id}/replace-via-upstream`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ quantity: 1 }),
      }
    );
    expect(r3SampleRes.status).toBe(200);
    expect(r3SampleRes.data.status).toBe('orphan');
    expect(r3SampleRes.data.cards).toEqual([]);

    const [orderAfterSample] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W23-FALLBACK'));
    const plainAfterSample = await readDeliveryPayload(
      appCtx.env,
      'ORD-W23-FALLBACK',
      orderAfterSample.deliveredPayload
    );
    expect(plainAfterSample).not.toContain('accthub.mail');
    expect(plainAfterSample).toContain('UP-B-REPLACED-CARD-1');
    expect(plainAfterSample).toContain('LOCAL-FALLBACK-REAL-CARD-02');

    // 订单执行全额钱包退款：原单 3 张卡 + 本地兜底换新的第 4 张卡原子打入 quarantined 隔离，7 项对账 0 偏差
    const refundRes = await processOrderRefund(appCtx.env, 'ORD-W23-FALLBACK', { route: 'wallet' });
    expect(refundRes.refund.status).toBe('succeeded');

    const quarantinedCards = await appCtx.db
      .select()
      .from(productCards)
      .where(and(eq(productCards.orderNo, 'ORD-W23-FALLBACK'), eq(productCards.status, 'quarantined')));
    expect(quarantinedCards).toHaveLength(4);
    await assertAllSevenFinanceChecksPass(appCtx);
  });

  it('3. 多轮并发换卡乐观 CAS 合流防丢卡 + 在线订单存在历史 expired 支付单时的付款确认兼容', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const { warrantyProd } = await seedBaseCatalog(appCtx);
    const { buyer } = await seedPaidBuyer(appCtx, 'w23-multi-cas@example.test', 100);

    // 在线支付订单曾有一笔 expired 旧支付单，后重开新支付单 paid 成交（quantity = 3）
    await appCtx.db.insert(orders).values({
      orderNo: 'ORD-W23-MULTI-CAS',
      publicOrderNo: 'AHQ-00000000000000000000000000000233',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: warrantyProd.id,
      productTitle: warrantyProd.title,
      specId: 'default',
      quantity: 3,
      unitPrice: 60,
      totalAmount: 180,
      paymentMethod: 'alipay_f2f',
      paymentIntentNo: 'PI-W23-PAID-2',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(appCtx.env, 'ORD-W23-MULTI-CAS', 'INIT-1\nINIT-2\nINIT-3'),
      warrantyType: 'full_period',
      warrantyDays: 30,
    });
    await appCtx.db.insert(paymentIntents).values([
      {
        intentNo: 'PI-W23-EXPIRED-1',
        bizType: 'order',
        bizRef: 'ORD-W23-MULTI-CAS',
        userId: buyer.id,
        siteAgentId: 0,
        provider: 'alipay_f2f',
        currency: 'CNY',
        amountCny: 180,
        payAmount: 180,
        status: 'expired',
        expiresAt: '2026-01-01 00:00:00',
      },
      {
        intentNo: 'PI-W23-PAID-2',
        bizType: 'order',
        bizRef: 'ORD-W23-MULTI-CAS',
        userId: buyer.id,
        siteAgentId: 0,
        provider: 'alipay_f2f',
        currency: 'CNY',
        amountCny: 180,
        payAmount: 180,
        providerTradeNo: 'ALI-TRADE-W23-PAID',
        status: 'paid',
        fulfillStatus: 'succeeded',
        expiresAt: '2026-12-31 00:00:00',
      },
    ]);

    await appCtx.db.insert(upstreamSources).values({
      id: 233,
      name: 'W23并发供应商',
      baseUrl: 'https://conc-up.w23.test',
      adapterType: 'accthub_v1',
    });
    await appCtx.db.insert(productUpstreamBindings).values({
      productId: warrantyProd.id,
      specId: 'default',
      sourceId: 233,
      upstreamItemId: 'CONC-ITEM',
      cachedStock: 20,
      cachedCost: 10,
    });

    let issuedSeq = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        issuedSeq += 1;
        return Response.json({
          order_no: `UP-CONC-${issuedSeq}`,
          status: 'delivered',
          cards: [`CONC-REPLACED-CARD-${issuedSeq}`],
          actual_cost: 10,
        });
      })
    );

    const [tkA, tkB, tkC, tkD] = await appCtx.db
      .insert(supportTickets)
      .values([
        {
          ticketNo: 'TK-W23-CA',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-MULTI-CAS',
          category: 'after_sale',
          subject: '第 1 件换新',
          status: 'open',
        },
        {
          ticketNo: 'TK-W23-CB',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-MULTI-CAS',
          category: 'after_sale',
          subject: '并发第 2 件换新',
          status: 'open',
        },
        {
          ticketNo: 'TK-W23-CC',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-MULTI-CAS',
          category: 'after_sale',
          subject: '并发第 3 件换新',
          status: 'open',
        },
        {
          ticketNo: 'TK-W23-CD',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-MULTI-CAS',
          category: 'after_sale',
          subject: '并发超额第 4 件换新',
          status: 'open',
        },
      ])
      .returning();

    // 先完成第 1 轮（剩余额度 = 2）
    const round1 = await procureAfterSaleReplacementForTicket(appCtx.env, {
      ticketId: tkA.id,
      quantity: 1,
      originUrl: 'https://shop.w23.test',
    });
    expect(round1.status).toBe('delivered');
    expect(round1.cards).toEqual(['CONC-REPLACED-CARD-1']);

    // 3 张工单并发争抢剩余 2 件换新额度：须严格成功 2 张、拒绝 1 张，且两笔成功换新的卡密经乐观 CAS 合流不丢失
    const multiOutcomes = await Promise.allSettled([
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkB.id,
        quantity: 1,
        originUrl: 'https://shop.w23.test',
      }),
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkC.id,
        quantity: 1,
        originUrl: 'https://shop.w23.test',
      }),
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkD.id,
        quantity: 1,
        originUrl: 'https://shop.w23.test',
      }),
    ]);

    const succeeded = multiOutcomes.filter((o) => o.status === 'fulfilled');
    const rejected = multiOutcomes.filter((o) => o.status === 'rejected');
    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/累计换新数量已达上限/);
    expect(issuedSeq).toBe(3);

    const totalReplaced = await sumActiveReplacementQuantityByOrderRepo(appCtx.db, 'ORD-W23-MULTI-CAS');
    expect(totalReplaced).toBe(3);

    const [updatedOrder] = await appCtx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W23-MULTI-CAS'));
    expect(updatedOrder.upstreamCostTotal).toBe(30);
    const finalPlain = await readDeliveryPayload(
      appCtx.env,
      'ORD-W23-MULTI-CAS',
      updatedOrder.deliveredPayload
    );
    expect(finalPlain).toContain('INIT-1');
    expect(finalPlain).toContain('CONC-REPLACED-CARD-1');
    expect(finalPlain).toContain('CONC-REPLACED-CARD-2');
    expect(finalPlain).toContain('CONC-REPLACED-CARD-3');

    const upRecords = await appCtx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.replacementOrderNo, 'ORD-W23-MULTI-CAS'));
    expect(upRecords).toHaveLength(3);
    expect(upRecords.every((r) => r.status === 'succeeded')).toBe(true);
    await assertAllSevenFinanceChecksPass(appCtx);
  });

  it('4. 组合套餐（Bundle）与拼车席位（Seats）订单自动换卡边界防护：拒绝单 SKU 误替换破坏多子品/席位凭证', async () => {
    ctx = createTestApp();
    const appCtx = ctx;
    const { catId, warrantyProd } = await seedBaseCatalog(appCtx);
    const { buyer } = await seedPaidBuyer(appCtx, 'w23-modes@example.test', 100);

    const [bundleProd, seatsProd] = await appCtx.db
      .insert(products)
      .values([
        {
          categoryId: catId,
          ownerAgentId: 0,
          slug: 'w23-bundle-prod',
          title: 'Wave23 双子品组合套餐',
          basePrice: 99,
          stockMode: 'cards',
          bundleItemsJson: JSON.stringify([{ product_id: warrantyProd.id, spec_id: 'default', quantity: 2 }]),
          warrantyType: 'days',
          warrantyDays: 15,
          isActive: 1,
        },
        {
          categoryId: catId,
          ownerAgentId: 0,
          slug: 'w23-seats-prod',
          title: 'Wave23 拼车席位商品',
          basePrice: 35,
          stockMode: 'seats',
          seatTotal: 10,
          seatUsed: 1,
          warrantyType: 'days',
          warrantyDays: 15,
          isActive: 1,
        },
      ])
      .returning();

    await appCtx.db.insert(orders).values([
      {
        orderNo: 'ORD-W23-BUNDLE',
        userId: buyer.id,
        agentId: 0,
        contactEmail: buyer.email,
        productId: bundleProd.id,
        productTitle: bundleProd.title,
        unitPrice: 99,
        totalAmount: 99,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'BUNDLE-PAYLOAD',
      },
      {
        orderNo: 'ORD-W23-SEATS',
        userId: buyer.id,
        agentId: 0,
        contactEmail: buyer.email,
        productId: seatsProd.id,
        productTitle: seatsProd.title,
        unitPrice: 35,
        totalAmount: 35,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'SEAT-PAYLOAD',
      },
    ]);

    const [tkBundle, tkSeats] = await appCtx.db
      .insert(supportTickets)
      .values([
        {
          ticketNo: 'TK-W23-BUNDLE',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-BUNDLE',
          category: 'after_sale',
          subject: '组合套餐子品换新',
          status: 'open',
        },
        {
          ticketNo: 'TK-W23-SEATS',
          siteAgentId: 0,
          userId: buyer.id,
          contactEmail: buyer.email,
          orderNo: 'ORD-W23-SEATS',
          category: 'after_sale',
          subject: '拼车席位重置',
          status: 'open',
        },
      ])
      .returning();

    await expect(
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkBundle.id,
        originUrl: 'https://shop.w23.test',
      })
    ).rejects.toThrow(/组合套餐商品/);

    await expect(
      procureAfterSaleReplacementForTicket(appCtx.env, {
        ticketId: tkSeats.id,
        originUrl: 'https://shop.w23.test',
      })
    ).rejects.toThrow(/拼车席位商品/);
  });
});
