import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agents,
  agentTiers,
  agentWithdrawals,
  categories,
  categoryGroups,
  commissionLedger,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  restockSubscriptions,
  supportTickets,
  tenantDomains,
  ticketMessages,
  upstreamSources,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { listProductTitlesByIdsRepo } from '../../worker/domains/admin/admin.cards-tools.repo';
import { queryAdminMembersRepo } from '../../worker/domains/admin/admin.members.repo';
import { updateMainAgentTierAndCascadeRepo } from '../../worker/domains/admin/admin.ops.repo';
import { loadAdminOverviewRaw } from '../../worker/domains/admin/admin.overview.repo';
import { createDb } from '../../worker/infra/db';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('B8 垂直领域终局集成测试：Admin / Finance 对账与资金守恒（真实 SQLite/D1 + Drizzle）', () => {
  let ctx: TestAppContext;
  let categoryId: number;
  let tierId: number;
  let adminHeaders: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminHeaders = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai', name: 'AI 专区', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'gpt', name: 'ChatGPT', sortOrder: 1 })
      .returning();
    categoryId = cat.id;

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'partner_v4',
        name: 'V4 合伙人',
        levelRank: 4,
        minRecharge: 2000,
        discountRate: 0.7,
      })
      .returning();
    tierId = tier.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 后台鉴权隔离、商品/等级防亏双向拦截、删品固化历史订单质保与级联抬升防倒挂', async () => {
    // 非管理员访问 /overview -> 403
    const unauth = await ctx.jsonRequest('/api/admin/overview');
    expect(unauth.status).toBe(403);

    // 1) 防亏拦截：最低代理 0.70 折，商品售价 ¥100、成本 ¥80 -> 折后 ¥70 < ¥80 被拒 400
    const badProd = await ctx.jsonRequest<{ code: string }>('/api/admin/products', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        category_id: categoryId,
        title: '亏损测试商品',
        base_price: 100,
        cost_price: 80,
      }),
    });
    expect(badProd.status).toBe(400);
    expect(badProd.data.code).toBe('BELOW_COST_MARGIN');

    // 合法定价（售价 ¥150、成本 ¥80，0.70 折 = ¥105 >= ¥80）创建成功
    const okProd = await ctx.jsonRequest<{ id: number; ok: boolean }>('/api/admin/products', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        category_id: categoryId,
        title: '正常毛利商品',
        base_price: 150,
        cost_price: 80,
        warranty_type: 'none',
        warranty_days: 0,
      }),
    });
    expect(okProd.status).toBe(200);
    const prodId = okProd.data.id;

    // 2) 等级防亏拦截：尝试把 V4 折率降到 0.50（¥150 * 0.5 = ¥75 < ¥80）-> 被拒 400
    const badTier = await ctx.jsonRequest<{ code: string }>(`/api/admin/agent-tiers/${tierId}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ discount_rate: 0.5 }),
    });
    expect(badTier.status).toBe(400);
    expect(badTier.data.code).toBe('TIER_DISCOUNT_CAUSES_LOSS');

    // 3) 级联抬升防倒挂：一级代理名下有 0.75 折下级等级，主站将 V4 折率抬高到 0.80 后，下级等级自动同步抬升至 0.80
    const [agUser] = await ctx.db
      .insert(users)
      .values({ email: 'a1@example.com', displayName: 'A1', passwordHash: 'x', role: 'agent' })
      .returning();
    const [ag] = await ctx.db
      .insert(agents)
      .values({
        userId: agUser.id,
        slug: 'a1-shop',
        brandName: 'A1',
        apiKey: 'ah_agent_a1_cascade',
        tierId,
        status: 'active',
      })
      .returning();
    const [subTier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: ag.id,
        code: 'sub_75',
        name: '下级75折',
        levelRank: 1,
        minRecharge: 100,
        discountRate: 0.75,
      })
      .returning();

    const upTier = await ctx.jsonRequest(`/api/admin/agent-tiers/${tierId}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ discount_rate: 0.8 }),
    });
    expect(upTier.status).toBe(200);
    const subAfter = (await ctx.db.select().from(agentTiers).where(eq(agentTiers.id, subTier.id)))[0];
    expect(subAfter.discountRate).toBe(0.8);

    // 4) 删品前固化历史订单质保快照（防止无质保商品删除后订单复活默认 30 天质保）
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-WARRANTY-SNAP',
      contactEmail: 'w@example.com',
      productId: prodId,
      productTitle: '正常毛利商品',
      specId: 'default',
      specName: '标准月卡',
      quantity: 1,
      unitPrice: 150,
      totalAmount: 150,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      warrantyType: '',
      warrantyDays: 0,
      warrantySummary: '',
    });
    const delRes = await ctx.jsonRequest(`/api/admin/products/${prodId}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    const ordSnap = (await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-WARRANTY-SNAP')))[0];
    expect(ordSnap.warrantyType).toBe('none');
    expect(ordSnap.warrantyDays).toBe(0);
  });

  it('2. [S01][B01] 标准退款隔离原卡、按实际资金冲正分润并单列应收', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId,
        slug: 'csv-prod',
        title: '=CMD|calc',
        basePrice: 100,
        stockMode: 'cards',
        salesCount: 2,
        isActive: 1,
      })
      .returning();

    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'buyer-fin@example.com', displayName: 'Buyer', passwordHash: 'x', balance: 20 })
      .returning();
    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'agent-fin@example.com',
        displayName: 'Agent',
        passwordHash: 'x',
        role: 'agent',
        balance: 8,
      })
      .returning();
    await ctx.db.insert(walletTransactions).values([
      {
        userId: buyer.id,
        type: 'recharge',
        amount: 20,
        balanceAfter: 20,
        refNo: 'TEST-INIT-BUYER',
        note: '测试夹具初始余额',
      },
      {
        userId: agentUser.id,
        type: 'recharge',
        amount: 8,
        balanceAfter: 8,
        refNo: 'TEST-INIT-AGENT',
        note: '测试夹具初始余额',
      },
    ]);
    const [ag] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'fin-shop',
        brandName: '对账分站',
        apiKey: 'ah_agent_fin_01',
        tierId,
        totalRevenue: 200,
        totalCommission: 40,
        status: 'active',
      })
      .returning();

    // 订单 1（正常已交付，含卡密）
    await ctx.db.insert(orders).values([
      {
        orderNo: 'ORD-FIN-KEEP',
        userId: buyer.id,
        agentId: ag.id,
        tenantSlug: ag.slug,
        contactEmail: buyer.email,
        productId: prod.id,
        productTitle: '=CMD|calc',
        specId: 'default',
        specName: '标准版',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        upstreamCostTotal: 50,
        commissionAmount: 20,
        paymentMethod: 'balance',
        channel: 'web',
        status: 'delivered',
      },
      {
        orderNo: 'ORD-FIN-REFUND',
        userId: buyer.id,
        agentId: ag.id,
        tenantSlug: ag.slug,
        contactEmail: buyer.email,
        productId: prod.id,
        productTitle: '=CMD|calc',
        specId: 'default',
        specName: '标准版',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        commissionAmount: 20,
        paymentMethod: 'balance',
        channel: 'web',
        status: 'delivered',
      },
    ]);
    await ctx.db.insert(productCards).values({
      productId: prod.id,
      specId: 'default',
      cardContent: 'RESTOCK-CARD-001',
      status: 'sold',
      orderNo: 'ORD-FIN-REFUND',
    });
    await ctx.db.insert(commissionLedger).values({
      orderNo: 'ORD-FIN-REFUND',
      beneficiaryAgentId: ag.id,
      sourceAgentId: ag.id,
      hopDistance: 0,
      rewardType: 'direct_sale',
      amount: 20,
      note: '分润',
    });

    // 过去的回库请求也必须隔离原卡。
    const refRes = await ctx.jsonRequest<{ ok: boolean; restocked: boolean }>(
      '/api/admin/orders/ORD-FIN-REFUND/refund',
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({ restock: true }) }
    );
    expect(refRes.status).toBe(200);
    expect(refRes.data.restocked).toBe(false);

    // 重复退款必须被 CAS 拦截返回 409
    const dupRef = await ctx.jsonRequest('/api/admin/orders/ORD-FIN-REFUND/refund', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ restock: true }),
    });
    expect(dupRef.status).toBe(409);

    // 实际扣回 8，差额 12 为应收，原卡继续绑定原订单。
    const buyerAfter = (await ctx.db.select().from(users).where(eq(users.id, buyer.id)))[0];
    const agentAfter = (await ctx.db.select().from(users).where(eq(users.id, agentUser.id)))[0];
    const cardAfter = (
      await ctx.db.select().from(productCards).where(eq(productCards.productId, prod.id))
    )[0];
    expect(buyerAfter.balance).toBe(120);
    expect(agentAfter.balance).toBe(0);
    expect(cardAfter.status).toBe('quarantined');
    expect(cardAfter.orderNo).toBe('ORD-FIN-REFUND');
    expect(
      await ctx.d1
        .prepare(
          'SELECT recovered_amount, receivable_amount FROM refund_commission_recoveries WHERE order_no = ?'
        )
        .bind('ORD-FIN-REFUND')
        .first()
    ).toEqual({ recovered_amount: 8, receivable_amount: 12 });
    expect(
      await ctx.d1
        .prepare('SELECT amount FROM wallet_transactions WHERE user_id = ? AND ref_no = ?')
        .bind(agentUser.id, 'ORD-FIN-REFUND')
        .first<number>('amount')
    ).toBe(-8);

    // 提现审核驳回自动退回已冻结金额（补齐已冻结前的入账与提现冻结流水以保持双式账本闭环）。
    const [wd] = await ctx.db
      .insert(agentWithdrawals)
      .values({
        agentId: ag.id,
        userId: agentUser.id,
        amount: 50,
        channel: 'alipay',
        accountInfo: 'ag@alipay.com',
        status: 'pending',
      })
      .returning();
    await ctx.db.insert(walletTransactions).values([
      {
        userId: agentUser.id,
        type: 'recharge',
        amount: 50,
        balanceAfter: 50,
        refNo: 'TEST-PRE-WD-TOPUP',
        note: '提现前历史入账',
      },
      {
        userId: agentUser.id,
        type: 'withdraw',
        amount: -50,
        balanceAfter: 0,
        refNo: `WD-${wd.id}`,
        note: '申请收益提现冻结',
      },
    ]);
    const rejWd = await ctx.jsonRequest<{ ok: boolean; status: string }>(`/api/admin/withdrawals/${wd.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'rejected', admin_note: '账号有误' }),
    });
    expect(rejWd.status).toBe(200);
    const agentAfterWd = (await ctx.db.select().from(users).where(eq(users.id, agentUser.id)))[0];
    expect(agentAfterWd.balance).toBe(50);

    // 财务对账总览：1 笔有效订单 GMV=100, 上游成本=50, 分润=20 -> 净利=30，且 4 项资金守恒巡检全通过
    const recon = await ctx.jsonRequest<{
      summary: { gross_gmv: number; platform_net_profit: number; refunded_orders: number };
      integrity_checks: Array<{ key: string; passed: boolean }>;
    }>('/api/admin/finance/reconciliation?days=30', { headers: adminHeaders });
    expect(recon.status).toBe(200);
    expect(recon.data.summary.gross_gmv).toBe(100);
    expect(recon.data.summary.platform_net_profit).toBe(30);
    expect(recon.data.summary.refunded_orders).toBe(1);
    expect(recon.data.integrity_checks.filter((c) => !c.passed).map((c) => c.key)).toEqual([]);

    // CSV 导出：含 UTF-8 BOM 且对 "=CMD|calc" 自动前置单引号防 Excel 公式注入
    const csvResp = await ctx.request('/api/admin/finance/reconciliation/csv?days=30', {
      headers: adminHeaders,
    });
    expect(csvResp.status).toBe(200);
    // Response.prototype.text() 会按 Fetch 标准自动剥离 UTF-8 BOM，因此通过原始字节校验前导 BOM
    const csvBytes = new Uint8Array(await csvResp.arrayBuffer());
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8').decode(csvBytes);
    expect(csvText).toContain(`"'=CMD|calc"`);

    // 总控概览接口正常返回完整结构
    const ov = await ctx.jsonRequest<{ stats: { total_orders: number } }>('/api/admin/overview', {
      headers: adminHeaders,
    });
    expect(ov.status).toBe(200);
    expect(ov.data.stats.total_orders).toBe(2);
  });

  it('3. admin/overview 优化验证：私有商品绝不混入主站商品列表与 total_products 计数，agents 聚合统计正确', async () => {
    const [mainProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId,
        slug: 'overview-main-prod',
        title: '主站测试商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 's1', name: '标准', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'ov-agent@example.com',
        displayName: 'Overview Agent',
        passwordHash: 'x',
        role: 'agent',
      })
      .returning();

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId,
        slug: 'ov-shop',
        brandName: 'Overview 代理店',
        apiKey: 'ak-ov-shop-1',
        status: 'active',
        totalRevenue: 200,
        totalCommission: 30,
      })
      .returning();

    await ctx.db.insert(products).values({
      ownerAgentId: agent.id,
      categoryId,
      slug: 'overview-private-prod',
      title: '分站私有商品-不应入主站',
      basePrice: 88,
      stockMode: 'manual_stock',
      manualStock: 10,
      specsJson: JSON.stringify([{ id: 's1', name: '标准', price: 88 }]),
      isActive: 1,
    });

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-OV-STAT-1',
      publicOrderNo: 'PUB-OV-STAT-1',
      agentId: agent.id,
      productId: mainProd.id,
      productTitle: mainProd.title,
      specId: 's1',
      specName: '标准',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'buyer@example.com',
      paymentMethod: 'balance',
      status: 'delivered',
    });

    const ov = await ctx.jsonRequest<{
      stats: { total_products: number; total_agents: number; total_orders: number };
      products: Array<{ slug: string }>;
      agents: Array<{ id: number; downline_count: number; domains_count: number; total_revenue: number }>;
    }>('/api/admin/overview', { headers: adminHeaders });

    expect(ov.status).toBe(200);
    expect(ov.data.stats.total_products).toBe(1);
    expect(ov.data.products.map((p) => p.slug)).toEqual(['overview-main-prod']);
    expect(ov.data.stats.total_agents).toBe(1);
    expect(ov.data.stats.total_orders).toBe(1);
    const agStat = ov.data.agents.find((a) => a.id === agent.id);
    expect(agStat?.downline_count).toBe(0);
    expect(agStat?.domains_count).toBe(0);
    expect(agStat?.total_revenue).toBe(200);
  });

  it('4. 提现打款审批 PUT /api/admin/withdrawals/:id { action: paid } 自动抵扣冻结后新增欠款与防重放 409', async () => {
    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'wd-paid-offset@example.com',
        displayName: 'WDOffset',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [ag] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'wd-paid-shop',
        brandName: '提现抵扣测试店',
        apiKey: 'ak-wd-paid-offset',
        tierId,
        status: 'active',
      })
      .returning();

    // 提现单提交冻结 ¥100（此时无欠款）；冻结期间因订单退款新增两笔共计 ¥40 分润欠款
    const [wd] = await ctx.db
      .insert(agentWithdrawals)
      .values({
        agentId: ag.id,
        userId: agentUser.id,
        amount: 100,
        feeRate: 0,
        feeAmount: 0,
        netAmount: 100,
        channel: 'alipay',
        accountInfo: 'wd-paid@alipay.com',
        accountName: '测试收款人',
        status: 'pending',
      })
      .returning();

    await ctx.d1
      .prepare(
        `INSERT INTO refund_commission_recoveries (order_no, beneficiary_agent_id, user_id, assessed_amount, recovered_amount, receivable_amount)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        'ORD-WD-REC-A',
        ag.id,
        agentUser.id,
        12.5,
        0,
        12.5,
        'ORD-WD-REC-B',
        ag.id,
        agentUser.id,
        27.5,
        0,
        27.5
      )
      .run();

    const payRes = await ctx.jsonRequest<{
      ok: boolean;
      status: string;
      offset_amount: number;
      net_amount: number;
    }>(`/api/admin/withdrawals/${wd.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'paid', admin_note: '已线下打款' }),
    });
    expect(payRes.status).toBe(200);
    expect(payRes.data).toEqual({
      ok: true,
      status: 'paid',
      offset_amount: 40,
      net_amount: 60,
    });

    const [wdAfter] = await ctx.db.select().from(agentWithdrawals).where(eq(agentWithdrawals.id, wd.id));
    expect(wdAfter.status).toBe('paid');
    expect(wdAfter.netAmount).toBe(60);
    expect(wdAfter.adminNote).toContain('40.00');

    const recRows = (
      await ctx.d1
        .prepare(
          'SELECT order_no, recovered_amount, receivable_amount FROM refund_commission_recoveries WHERE beneficiary_agent_id = ?'
        )
        .bind(ag.id)
        .all()
    ).results as Array<{ order_no: string; recovered_amount: number; receivable_amount: number }>;
    expect(recRows.every((r) => r.receivable_amount === 0)).toBe(true);

    const txs = await ctx.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, agentUser.id));
    expect(txs.filter((t) => t.type === 'withdraw_refund').reduce((s, t) => s + t.amount, 0)).toBe(40);
    expect(txs.filter((t) => t.type === 'commission_clawback').reduce((s, t) => s + t.amount, 0)).toBe(-40);
    const [userAfter] = await ctx.db.select().from(users).where(eq(users.id, agentUser.id));
    expect(userAfter.balance).toBe(0);

    // 重复审批打款必须被 CAS 拦截返回 409
    const dupRes = await ctx.jsonRequest(`/api/admin/withdrawals/${wd.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'paid' }),
    });
    expect(dupRes.status).toBe(409);
  });

  it('5. strictD1 100 绑参硬上限回归：120 主站商品 / 120 代理分站 / 100 工单调用 loadAdminOverviewRaw 与相邻接口 0 报错且统计全准', async () => {
    // 1) 构造严格模拟 Cloudflare D1 100 绑定参数上限的 D1 代理
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const proxy: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          if (values.length > 100) {
            throw new Error(`D1_ERROR: too many SQL variables (got ${values.length}, max 100)`);
          }
          return wrapStmt(stmt.bind(...values));
        },
        first: (<T = unknown>(colName?: string) =>
          colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>()) as D1PreparedStatement['first'],
        all: <T = Record<string, unknown>>() => stmt.all<T>(),
        run: <T = Record<string, unknown>>() => stmt.run<T>(),
        raw: ((options?: { columnNames?: boolean }) =>
          options?.columnNames === true
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false })) as D1PreparedStatement['raw'],
      };
      return proxy;
    };
    const strictD1: D1Database = {
      prepare: (query: string) => wrapStmt(ctx.d1.prepare(query)),
      batch: <T = unknown>(statements: D1PreparedStatement[]) => ctx.d1.batch<T>(statements),
      exec: (query: string) => ctx.d1.exec(query),
      withSession: (constraint?: string) => ctx.d1.withSession(constraint),
      dump: () => ctx.d1.dump(),
    };
    const strictDb = createDb(strictD1);

    // 2) 创建 1 个上游货源与 120 个主站商品（含可用卡密、waiting 补货订阅、启用上游绑定）
    const [src] = await ctx.db.insert(upstreamSources).values({ name: 'D1限额上游' }).returning();
    const insertedProducts: Array<{ id: number; title: string }> = [];
    for (let start = 0; start < 120; start += 15) {
      const rows = await ctx.db
        .insert(products)
        .values(
          Array.from({ length: 15 }, (_, idx) => {
            const n = start + idx + 1;
            return {
              ownerAgentId: 0,
              categoryId,
              slug: `d1-ov-prod-${n}`,
              title: `Overview限额商品-${n}`,
              basePrice: 50,
              stockMode: 'cards',
              specsJson: JSON.stringify([{ id: 'std', name: '标准', price: 50 }]),
              isActive: 1,
            };
          })
        )
        .returning({ id: products.id, title: products.title });
      insertedProducts.push(...rows);
    }
    expect(insertedProducts).toHaveLength(120);

    for (let start = 0; start < insertedProducts.length; start += 20) {
      const slice = insertedProducts.slice(start, start + 20);
      await ctx.db.insert(productCards).values(
        slice.flatMap((p, idx) => [
          { productId: p.id, specId: 'std', cardContent: `OV-C1-${p.id}-${idx}`, status: 'available' },
          { productId: p.id, specId: 'std', cardContent: `OV-C2-${p.id}-${idx}`, status: 'available' },
        ])
      );
      await ctx.db.insert(restockSubscriptions).values(
        slice.map((p) => ({
          siteAgentId: 0,
          productId: p.id,
          specId: 'std',
          email: `wait-${p.id}@example.com`,
          status: 'waiting',
        }))
      );
      await ctx.db.insert(productUpstreamBindings).values(
        slice.map((p) => ({
          productId: p.id,
          specId: 'std',
          sourceId: src.id,
          upstreamItemId: `UP-${p.id}`,
          cachedStock: 7,
          isEnabled: 1,
        }))
      );
    }

    // 3) 创建 120 个代理用户与 120 个代理分站（含主域与备用域、下级低折等级）
    const insertedAgents: Array<{ id: number; userId: number; slug: string }> = [];
    for (let start = 0; start < 120; start += 20) {
      const agentUsers = await ctx.db
        .insert(users)
        .values(
          Array.from({ length: 20 }, (_, idx) => {
            const n = start + idx + 1;
            return {
              email: `ov-ag-${n}@example.com`,
              displayName: `OvAg-${n}`,
              passwordHash: 'x',
              role: 'agent',
            };
          })
        )
        .returning({ id: users.id });
      const agRows = await ctx.db
        .insert(agents)
        .values(
          agentUsers.map((u, idx) => {
            const n = start + idx + 1;
            return {
              userId: u.id,
              tierId,
              slug: `ov-shop-${n}`,
              brandName: `分站-${n}`,
              apiKey: `ak-ov-${n}`,
              status: 'active',
            };
          })
        )
        .returning({ id: agents.id, userId: agents.userId, slug: agents.slug });
      insertedAgents.push(...agRows);
    }
    expect(insertedAgents).toHaveLength(120);

    for (let start = 0; start < insertedAgents.length; start += 20) {
      const slice = insertedAgents.slice(start, start + 20);
      await ctx.db.insert(tenantDomains).values(
        slice.flatMap((ag) => [
          {
            agentId: ag.id,
            hostname: `primary-${ag.id}.ov.test`,
            domainType: 'custom',
            isPrimary: 1,
            status: 'active',
            sslStatus: 'active',
          },
          {
            agentId: ag.id,
            hostname: `backup-${ag.id}.ov.test`,
            domainType: 'custom',
            isPrimary: 0,
            status: 'active',
            sslStatus: 'active',
          },
        ])
      );
      await ctx.db.insert(agentTiers).values(
        slice.map((ag) => ({
          ownerAgentId: ag.id,
          code: `sub_low_${ag.id}`,
          name: '下级低折',
          levelRank: 1,
          minRecharge: 10,
          discountRate: 0.72,
        }))
      );
    }

    // 4) 创建 100 条工单（每条 2 条消息）
    const insertedTickets: Array<{ id: number }> = [];
    for (let start = 0; start < 100; start += 20) {
      const tRows = await ctx.db
        .insert(supportTickets)
        .values(
          Array.from({ length: 20 }, (_, idx) => {
            const n = start + idx + 1;
            return {
              ticketNo: `TK-D1-${n}`,
              siteAgentId: insertedAgents[n % insertedAgents.length].id,
              contactEmail: `tk-${n}@example.com`,
              subject: `工单-${n}`,
              status: 'open',
            };
          })
        )
        .returning({ id: supportTickets.id });
      insertedTickets.push(...tRows);
    }
    expect(insertedTickets).toHaveLength(100);
    for (let start = 0; start < insertedTickets.length; start += 20) {
      const slice = insertedTickets.slice(start, start + 20);
      await ctx.db.insert(ticketMessages).values(
        slice.flatMap((t) => [
          { ticketId: t.id, senderRole: 'user', senderName: 'U', content: 'msg1' },
          { ticketId: t.id, senderRole: 'admin', senderName: 'A', content: 'msg2' },
        ])
      );
    }

    // 5) 在 strictD1 代理下执行 loadAdminOverviewRaw 并逐一断言统计精确
    const raw = await loadAdminOverviewRaw(strictDb);
    expect(raw.products).toHaveLength(120);
    expect(raw.agents).toHaveLength(120);
    expect(raw.tickets).toHaveLength(100);
    expect(raw.stats.totalAgents).toBe(120);

    for (const p of insertedProducts) {
      expect(raw.cardMap.get(p.id)).toBe(2);
      expect(raw.restockMap.get(p.id)).toBe(1);
      expect(raw.bindingMap.get(p.id)).toEqual({ cnt: 1, up_stock: 7 });
    }
    for (const ag of insertedAgents) {
      const item = raw.agents.find((a) => a.id === ag.id);
      expect(item?.primary_domain).toBe(`primary-${ag.id}.ov.test`);
      expect(item?.domains_count).toBe(2);
    }
    for (const tk of insertedTickets) {
      const item = raw.tickets.find((t) => t.id === tk.id);
      expect(item?.message_count).toBe(2);
    }

    // 6) 顺带验证相邻加固接口在 strictD1 + 大数据集下的分片正确性
    const titleMap = await listProductTitlesByIdsRepo(
      strictDb,
      insertedProducts.map((p) => p.id)
    );
    expect(titleMap.size).toBe(120);
    expect(titleMap.get(insertedProducts[119].id)).toBe('Overview限额商品-120');

    await updateMainAgentTierAndCascadeRepo(strictDb, tierId, { discountRate: 0.85 });
    const sampleSub = await ctx.db
      .select({ discountRate: agentTiers.discountRate })
      .from(agentTiers)
      .where(eq(agentTiers.ownerAgentId, insertedAgents[119].id))
      .get();
    expect(sampleSub?.discountRate).toBe(0.85);

    const membersRes = await queryAdminMembersRepo(strictDb, {
      page: 1,
      page_size: 100,
      role: 'all',
      status: 'all',
      q: '',
    });
    expect(membersRes.items).toHaveLength(100);
  });
});
