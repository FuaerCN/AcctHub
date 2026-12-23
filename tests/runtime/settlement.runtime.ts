import { createHash } from 'node:crypto';
import { addMoney } from '@shared/domain/money';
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
  paymentPlugins,
  products,
  productUpstreamBindings,
  refundCommissionRecoveries,
  siteSettings,
  upstreamOrders,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { postAgentCommissions } from '../../worker/domains/agent/settlement-posting.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { createDb } from '../../worker/infra/db';
import { D1_TEST_SETUP_SECRET, type D1Harness, startD1Harness } from './runtime-harness';

describe('workerd D1 多级代理分润与并发开户升级', () => {
  let runtime: D1Harness | undefined;

  beforeEach(async () => {
    runtime = await startD1Harness();
  });

  afterEach(async () => {
    await runtime?.harness.close();
    runtime = undefined;
  });

  function getRuntime() {
    if (!runtime) throw new Error('D1 测试运行时未启动');
    return runtime;
  }

  async function post(path: string, data: unknown, headers?: Record<string, string>) {
    return getRuntime().worker.fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
  }

  it('D1-SETTLEMENT-MULTIHOP-CONCURRENT 四级链并发下单极差守恒且封禁中间节点不越级吞并', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-settle-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '分润测试站',
    });
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    const registerAgentUser = async (email: string) => {
      const res = await post('/api/auth/register', { email, password: 'LocalD1Password123!' });
      const body = (await res.json()) as { token: string; user: { id: number } };
      expect(res.status, JSON.stringify(body)).toBe(200);
      await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, body.user.id));
      return body;
    };

    const [u1, u2, u3, u4] = await Promise.all([
      registerAgentUser('chain-l1@example.test'),
      registerAgentUser('chain-l2@example.test'),
      registerAgentUser('chain-l3@example.test'),
      registerAgentUser('chain-l4@example.test'),
    ]);

    const [t1, t2, t3, t4] = await db
      .insert(agentTiers)
      .values([
        { code: 'c1', name: 'L1', discountRate: 0.6 },
        { code: 'c2', name: 'L2', discountRate: 0.7 },
        { code: 'c3', name: 'L3', discountRate: 0.8 },
        { code: 'c4', name: 'L4', discountRate: 0.9 },
      ])
      .returning();

    const [a1] = await db
      .insert(agents)
      .values({
        userId: u1.user.id,
        tierId: t1.id,
        ancestorPath: '/',
        slug: 'd1-c1',
        brandName: 'C1',
        apiKey: 'ak-c1',
        status: 'active',
      })
      .returning();
    const [a2] = await db
      .insert(agents)
      .values({
        userId: u2.user.id,
        tierId: t2.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 'd1-c2',
        brandName: 'C2',
        apiKey: 'ak-c2',
        status: 'active',
      })
      .returning();
    const [a3] = await db
      .insert(agents)
      .values({
        userId: u3.user.id,
        tierId: t3.id,
        parentAgentId: a2.id,
        ancestorPath: `/${a1.id}/${a2.id}/`,
        slug: 'd1-c3',
        brandName: 'C3',
        apiKey: 'ak-c3',
        status: 'suspended',
      })
      .returning();
    await db.insert(agents).values({
      userId: u4.user.id,
      tierId: t4.id,
      parentAgentId: a3.id,
      ancestorPath: `/${a1.id}/${a2.id}/${a3.id}/`,
      slug: 'd1-c4',
      brandName: 'C4',
      apiKey: 'ak-c4',
      markupPercent: 20,
      status: 'active',
    });

    // 在 L4 分站域名下注册买家，匹配多租户会话隔离
    const regBuyer = await post('http://d1-c4.localhost/api/auth/register', {
      email: 'chain-buyer@example.test',
      password: 'LocalD1Password123!',
    });
    const buyer = (await regBuyer.json()) as { token: string; user: { id: number } };
    expect(regBuyer.status, JSON.stringify(buyer)).toBe(200);
    await db.update(users).set({ balance: 500 }).where(eq(users.id, buyer.user.id));
    await db.insert(walletTransactions).values({
      userId: buyer.user.id,
      type: 'recharge',
      amount: 500,
      balanceAfter: 500,
      refNo: 'SEED-BUYER',
      note: '夹具充值',
    });

    const [grp] = await db.insert(categoryGroups).values({ slug: 'c-g', name: 'G' }).returning();
    const [cat] = await db.insert(categories).values({ groupId: grp.id, slug: 'c-c', name: 'C' }).returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'c-p',
        title: '四级分润商品',
        basePrice: 100,
        stockMode: 'manual_stock',
        manualStock: 50,
      })
      .returning();

    // 在 L4 分站并发下单 2 笔：零售价 120（100 * 1.2），L4 拿货 90 -> L4=30，L3 封禁=0，L2=10，L1=10
    const placeAtL4 = (key: string) =>
      post(
        'http://d1-c4.localhost/api/orders',
        {
          product_id: prod.id,
          quantity: 1,
          contact_email: 'chain-buyer@example.test',
          payment_method: 'balance',
          idempotency_key: key,
        },
        { Authorization: `Bearer ${buyer.token}` }
      );

    const [o1, o2] = await Promise.all([placeAtL4('c4-race-1'), placeAtL4('c4-race-2')]);
    expect(o1.status, JSON.stringify(await o1.clone().json())).toBe(200);
    expect(o2.status, JSON.stringify(await o2.clone().json())).toBe(200);

    const [b1, b2, b3, b4] = await Promise.all([
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u1.user.id)).get(),
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u2.user.id)).get(),
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u3.user.id)).get(),
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u4.user.id)).get(),
    ]);
    expect(b4?.balance).toBe(60);
    expect(b3?.balance).toBe(0);
    expect(b2?.balance).toBe(20);
    expect(b1?.balance).toBe(20);

    const allLedgers = await db.select().from(commissionLedger);
    expect(allLedgers.some((l) => l.beneficiaryAgentId === a3.id)).toBe(false);
    expect(await db.select().from(orders)).toHaveLength(2);
  });

  it('D1-UPGRADE-CONCURRENT 并发开通/升级仅扣款一次且上级仅收到一次开户分成', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-upg-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '升级测试站',
    });
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    const regParent = await post('/api/auth/register', {
      email: 'upg-parent@example.test',
      password: 'LocalD1Password123!',
    });
    const parentUid = ((await regParent.json()) as { user: { id: number } }).user.id;
    await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, parentUid));

    const [pTier] = await db
      .insert(agentTiers)
      .values({ code: 'p_top', name: 'Top', discountRate: 0.7 })
      .returning();
    const [parentAgent] = await db
      .insert(agents)
      .values({
        userId: parentUid,
        tierId: pTier.id,
        slug: 'upg-parent',
        brandName: 'UpgParent',
        apiKey: 'ak-upg-parent',
        apiKeyHash: createHash('sha256').update('ah_upg_parent').digest('hex'),
        status: 'active',
      })
      .returning();
    const [childTier] = await db
      .insert(agentTiers)
      .values({
        ownerAgentId: parentAgent.id,
        code: 'c_starter',
        name: '合作分站',
        minRecharge: 200,
        discountRate: 0.85,
      })
      .returning();

    // 在上级分站域名下注册下级申请账号
    const regChild = await post('http://upg-parent.localhost/api/auth/register', {
      email: 'upg-child@example.test',
      password: 'LocalD1Password123!',
    });
    const childBody = (await regChild.json()) as { token: string; user: { id: number } };
    expect(regChild.status, JSON.stringify(childBody)).toBe(200);
    await db.update(users).set({ balance: 300 }).where(eq(users.id, childBody.user.id));

    const openReq = () =>
      post(
        'http://upg-parent.localhost/api/agent/recharge',
        { target_tier_id: childTier.id, payment_method: 'balance', desired_slug: 'upg-child-shop' },
        { Authorization: `Bearer ${childBody.token}` }
      );

    const [r1, r2] = await Promise.all([openReq(), openReq()]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 402, 409]).toContain(statuses[1]);

    const childAfter = await db.select().from(users).where(eq(users.id, childBody.user.id)).get();
    const parentAfter = await db.select().from(users).where(eq(users.id, parentUid)).get();
    expect(childAfter?.balance).toBe(100);
    expect(parentAfter?.balance).toBe(200);
  });

  async function initSiteAndCreateUpstream(
    adminEmail: string,
    whSecret: string
  ): Promise<{ adminToken: string; sourceId: number; categoryId: number }> {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: adminEmail,
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '结算测试主站',
    });
    const setupBody = (await setup.json()) as { token: string };
    expect(setup.status, JSON.stringify(setupBody)).toBe(200);

    const db = createDb(getRuntime().d1);
    const [grp] = await db
      .insert(categoryGroups)
      .values({ slug: `g-${Date.now()}`, name: '测试分组' })
      .returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: `c-${Date.now()}`, name: '测试分类' })
      .returning();

    const upRes = await post(
      '/api/admin/upstreams',
      {
        name: '测试异步上游源',
        adapter_type: 'generic_json',
        auth_mode: 'hmac_sha256',
        base_url: 'https://supplier-settle.example.test/catalog',
        order_url: 'https://supplier-settle.example.test/order',
        api_secret: 'd1-settle-outbound-secret',
        webhook_secret: whSecret,
        cached_balance: 5000,
        status: 'active',
      },
      { Authorization: `Bearer ${setupBody.token}` }
    );
    const upBody = (await upRes.json()) as { id: number };
    expect(upRes.status, JSON.stringify(upBody)).toBe(200);
    return { adminToken: setupBody.token, sourceId: upBody.id, categoryId: cat.id };
  }

  async function sendUpstreamDeliveredWebhook(
    sourceId: number,
    whSecret: string,
    outTradeNo: string,
    cards: string[],
    cost: number
  ) {
    const payload: Record<string, unknown> = {
      out_trade_no: outTradeNo,
      trade_no: `UP-${outTradeNo}`,
      status: 'delivered',
      cards,
      cost,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const sign = await signUpstreamParams('hmac_sha256', payload, whSecret);
    return post(`/api/webhooks/upstream/${sourceId}`, { ...payload, sign });
  }

  async function sendEpayWebhook(intentNo: string, tradeNo: string, money: string, epayKey: string) {
    const params = {
      out_trade_no: intentNo,
      trade_no: tradeNo,
      trade_status: 'TRADE_SUCCESS',
      money,
      pid: 'd1-settle-pid',
    };
    const signingInput = Object.entries(params)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join('&');
    const sign = createHash('md5').update(`${signingInput}${epayKey}`).digest('hex');
    return post('/api/payments/webhook/epay', { ...params, sign });
  }

  it('D1-RECEIVABLE-10CONCURRENT-SETTLE 同代理欠款 22.00 下 10 并发各 4.00 入账全部收敛成功', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-10conc-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '十并发核销站',
    });
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    const reg = await post('/api/auth/register', {
      email: 'conc10-agent@example.test',
      password: 'LocalD1Password123!',
    });
    const uid = ((await reg.json()) as { user: { id: number } }).user.id;
    await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, uid));
    const [tier] = await db
      .insert(agentTiers)
      .values({ code: 'conc10', name: 'Conc10', discountRate: 0.8 })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        userId: uid,
        tierId: tier.id,
        ancestorPath: '/',
        slug: 'conc10-shop',
        brandName: 'Conc10',
        apiKey: 'ak-conc10',
        status: 'active',
      })
      .returning();

    const [grp] = await db.insert(categoryGroups).values({ slug: 'c10-g', name: 'G' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'c10-c', name: 'C' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'c10-p', title: 'P', basePrice: 10 })
      .returning();

    await db.insert(refundCommissionRecoveries).values([
      {
        orderNo: 'ORD-REC-A',
        beneficiaryAgentId: agent.id,
        userId: uid,
        assessedAmount: 7.33,
        recoveredAmount: 0,
        receivableAmount: 7.33,
      },
      {
        orderNo: 'ORD-REC-B',
        beneficiaryAgentId: agent.id,
        userId: uid,
        assessedAmount: 8.67,
        recoveredAmount: 0,
        receivableAmount: 8.67,
      },
      {
        orderNo: 'ORD-REC-C',
        beneficiaryAgentId: agent.id,
        userId: uid,
        assessedAmount: 6,
        recoveredAmount: 0,
        receivableAmount: 6,
      },
    ]);

    const orderNos = Array.from({ length: 10 }, (_, idx) => `ORD-10C-${idx}`);
    for (const orderNo of orderNos) {
      await db.insert(orders).values({
        orderNo,
        agentId: agent.id,
        contactEmail: 'buyer@example.test',
        productId: prod.id,
        productTitle: 'P',
        quantity: 1,
        unitPrice: 10,
        totalAmount: 10,
        status: 'processing',
      });
    }

    const results = await Promise.all(
      orderNos.map((orderNo) =>
        postAgentCommissions(db, {
          orderNo,
          amount: 4,
          postings: [
            {
              orderNo,
              userId: uid,
              beneficiaryAgentId: agent.id,
              sourceAgentId: agent.id,
              hopDistance: 0,
              rewardType: 'direct_sale',
              amount: 4,
              revenue: 10,
              walletNote: `分润入账 ${orderNo}`,
              note: `分润入账 ${orderNo}`,
            },
          ],
        })
      )
    );

    expect(results.every((r) => r.applied && r.amount === 4)).toBe(true);
    const recoveries = await db.select().from(refundCommissionRecoveries);
    expect(recoveries.every((r) => r.receivableAmount === 0 && r.recoveredAmount === r.assessedAmount)).toBe(
      true
    );
    const userRow = await db.select({ balance: users.balance }).from(users).where(eq(users.id, uid)).get();
    expect(userRow?.balance).toBe(18);

    const ledgers = await db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.beneficiaryAgentId, agent.id));
    const reversalSum = ledgers
      .filter((l) => l.rewardType === 'refund_reversal')
      .reduce((acc, l) => addMoney(acc, l.amount), 0);
    const earnSum = ledgers
      .filter((l) => l.rewardType === 'direct_sale')
      .reduce((acc, l) => addMoney(acc, l.amount), 0);
    expect(reversalSum).toBe(-22);
    expect(earnSum).toBe(40);
  });

  it('D1-RECEIVABLE-UPGRADE-CONCURRENT-8 上级欠款 15.00 下 8 名下级并发开通分成全成功', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-upg8-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '八并发升级站',
    });
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    await db
      .insert(siteSettings)
      .values({ key: 'agent_signup_platform_fee_pct', value: '50' })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: '50' } });

    const regParent = await post('/api/auth/register', {
      email: 'upg8-parent@example.test',
      password: 'LocalD1Password123!',
    });
    const parentUid = ((await regParent.json()) as { user: { id: number } }).user.id;
    await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, parentUid));

    const [pTier] = await db
      .insert(agentTiers)
      .values({ code: 'p8_top', name: 'Top8', discountRate: 0.7 })
      .returning();
    const [parentAgent] = await db
      .insert(agents)
      .values({
        userId: parentUid,
        tierId: pTier.id,
        slug: 'upg8-parent',
        brandName: 'Upg8Parent',
        apiKey: 'ak-upg8-parent',
        status: 'active',
      })
      .returning();
    const [childTier] = await db
      .insert(agentTiers)
      .values({
        ownerAgentId: parentAgent.id,
        code: 'c8_starter',
        name: '合作分站',
        minRecharge: 10,
        discountRate: 0.85,
      })
      .returning();

    await db.insert(refundCommissionRecoveries).values([
      {
        orderNo: 'ORD-U8-A',
        beneficiaryAgentId: parentAgent.id,
        userId: parentUid,
        assessedAmount: 7.33,
        recoveredAmount: 0,
        receivableAmount: 7.33,
      },
      {
        orderNo: 'ORD-U8-B',
        beneficiaryAgentId: parentAgent.id,
        userId: parentUid,
        assessedAmount: 7.67,
        recoveredAmount: 0,
        receivableAmount: 7.67,
      },
    ]);

    const childUsers = await Promise.all(
      Array.from({ length: 8 }, async (_, idx) => {
        const res = await post('http://upg8-parent.localhost/api/auth/register', {
          email: `upg8-c-${idx}@example.test`,
          password: 'LocalD1Password123!',
        });
        const body = (await res.json()) as { token: string; user: { id: number } };
        expect(res.status, JSON.stringify(body)).toBe(200);
        await db.update(users).set({ balance: 30 }).where(eq(users.id, body.user.id));
        return body;
      })
    );

    const upgradeResponses = await Promise.all(
      childUsers.map((child, idx) =>
        post(
          'http://upg8-parent.localhost/api/agent/recharge',
          { target_tier_id: childTier.id, payment_method: 'balance', desired_slug: `upg8-c-${idx}` },
          { Authorization: `Bearer ${child.token}` }
        )
      )
    );
    for (const res of upgradeResponses) {
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    }

    const recoveries = await db.select().from(refundCommissionRecoveries);
    expect(recoveries.every((r) => r.receivableAmount === 0)).toBe(true);
    const parentAfter = await db.select().from(users).where(eq(users.id, parentUid)).get();
    expect(parentAfter?.balance).toBe(25);
  });

  it('D1-RECEIVABLE-WITHDRAWAL-COMMISSION-RACE 提现与 4 并发佣金入账竞争无撞穿且余额精确 30.00', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-wdrace-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '提现竞争站',
    });
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    const reg = await post('/api/auth/register', {
      email: 'wd-race@example.test',
      password: 'LocalD1Password123!',
    });
    const agentBody = (await reg.json()) as { token: string; user: { id: number } };
    expect(reg.status).toBe(200);
    await db.update(users).set({ role: 'agent', balance: 50 }).where(eq(users.id, agentBody.user.id));
    await db.insert(walletTransactions).values({
      userId: agentBody.user.id,
      type: 'recharge',
      amount: 50,
      balanceAfter: 50,
      refNo: 'SEED-WD-RACE',
      note: '初始余额',
    });

    const [tier] = await db
      .insert(agentTiers)
      .values({ code: 'wd_t1', name: 'WD1', discountRate: 0.8 })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        userId: agentBody.user.id,
        tierId: tier.id,
        ancestorPath: '/',
        slug: 'wd-race',
        brandName: 'WDRace',
        apiKey: 'ak-wd-race',
        status: 'active',
      })
      .returning();

    const [grp] = await db.insert(categoryGroups).values({ slug: 'wd-g', name: 'G' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'wd-c', name: 'C' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'wd-p', title: 'P', basePrice: 10 })
      .returning();

    await db.insert(refundCommissionRecoveries).values([
      {
        orderNo: 'ORD-WD-REC-1',
        beneficiaryAgentId: agent.id,
        userId: agentBody.user.id,
        assessedAmount: 6.25,
        recoveredAmount: 0,
        receivableAmount: 6.25,
      },
      {
        orderNo: 'ORD-WD-REC-2',
        beneficiaryAgentId: agent.id,
        userId: agentBody.user.id,
        assessedAmount: 3.75,
        recoveredAmount: 0,
        receivableAmount: 3.75,
      },
    ]);

    const commOrders = ['ORD-WDC-1', 'ORD-WDC-2', 'ORD-WDC-3', 'ORD-WDC-4'];
    for (const orderNo of commOrders) {
      await db.insert(orders).values({
        orderNo,
        agentId: agent.id,
        contactEmail: 'b@example.test',
        productId: prod.id,
        productTitle: 'P',
        quantity: 1,
        unitPrice: 10,
        totalAmount: 10,
        status: 'processing',
      });
    }

    const [wdRes, ...commResults] = await Promise.all([
      post(
        'http://wd-race.localhost/api/agent/withdrawals',
        {
          amount: 30,
          channel: 'alipay',
          account_info: 'wd-race@example.test',
          account_name: '竞态测试',
        },
        { Authorization: `Bearer ${agentBody.token}` }
      ),
      ...commOrders.map((orderNo) =>
        postAgentCommissions(db, {
          orderNo,
          amount: 5,
          postings: [
            {
              orderNo,
              userId: agentBody.user.id,
              beneficiaryAgentId: agent.id,
              sourceAgentId: agent.id,
              hopDistance: 0,
              rewardType: 'direct_sale',
              amount: 5,
              revenue: 10,
              walletNote: `并发佣金 ${orderNo}`,
              note: `并发佣金 ${orderNo}`,
            },
          ],
        })
      ),
    ]);

    expect(wdRes.status, JSON.stringify(await wdRes.clone().json())).toBe(201);
    expect(commResults.every((r) => r.applied && r.amount === 5)).toBe(true);
    const recoveries = await db.select().from(refundCommissionRecoveries);
    expect(recoveries.every((r) => r.receivableAmount === 0)).toBe(true);
    const accountAfter = await db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.id, agentBody.user.id))
      .get();
    expect(accountAfter?.balance).toBe(30);
    const withdrawals = await db.select().from(agentWithdrawals);
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0].amount).toBe(30);
  });

  it('D1-NEW5-B2B-SUSPENDED-ASYNC-SPREAD 封禁中间节点走上游异步出卡仍按 10.05×3 精准派发极差 3.00', async () => {
    const whSecret = 'wh-new5-secret';
    const { sourceId, categoryId } = await initSiteAndCreateUpstream('d1-new5-admin@example.test', whSecret);
    const db = createDb(getRuntime().d1);

    const regAgent = async (email: string, balance: number) => {
      const res = await post('/api/auth/register', { email, password: 'LocalD1Password123!' });
      const body = (await res.json()) as { user: { id: number } };
      await db.update(users).set({ role: 'agent', balance }).where(eq(users.id, body.user.id));
      return body.user.id;
    };
    const [u1, u2, u3] = await Promise.all([
      regAgent('new5-l1@example.test', 0),
      regAgent('new5-l2@example.test', 0),
      regAgent('new5-l3@example.test', 100),
    ]);

    const [t1, t2, t3] = await db
      .insert(agentTiers)
      .values([
        { code: 'n5_1', name: 'N5-L1', discountRate: 0.7 },
        { code: 'n5_2', name: 'N5-L2', discountRate: 0.8 },
        { code: 'n5_3', name: 'N5-L3', discountRate: 0.85 },
      ])
      .returning();

    const [a1] = await db
      .insert(agents)
      .values({
        userId: u1,
        tierId: t1.id,
        ancestorPath: '/',
        slug: 'n5-l1',
        brandName: 'N5L1',
        apiKey: 'ak-n5-1',
        status: 'active',
      })
      .returning();
    const [a2] = await db
      .insert(agents)
      .values({
        userId: u2,
        tierId: t2.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 'n5-l2',
        brandName: 'N5L2',
        apiKey: 'ak-n5-2',
        status: 'suspended',
      })
      .returning();
    const l3Key = 'ah_new5_l3_api_key';
    await db.insert(agents).values({
      userId: u3,
      tierId: t3.id,
      parentAgentId: a2.id,
      ancestorPath: `/${a1.id}/${a2.id}/`,
      slug: 'n5-l3',
      brandName: 'N5L3',
      apiKey: 'ak-n5-3',
      apiKeyHash: createHash('sha256').update(l3Key).digest('hex'),
      status: 'active',
    });

    const [prod] = await db
      .insert(products)
      .values({
        categoryId,
        slug: 'new5-async-prod',
        title: '异步上游小数商品',
        basePrice: 10.05,
        stockMode: 'upstream',
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 10.05 }]),
      })
      .returning();
    await db.insert(productUpstreamBindings).values({
      productId: prod.id,
      specId: 'default',
      sourceId,
      upstreamItemId: 'UP-ITEM-N5',
      upstreamSpecId: 'default',
      fulfillmentMode: 'upstream_only',
      cachedCost: 5,
      cachedStock: 100,
      isEnabled: 1,
    });

    const ordRes = await post(
      '/api/v1/reseller/order',
      { product_id: prod.id, quantity: 3, idempotency_key: 'new5-async-1' },
      { 'X-API-Key': l3Key }
    );
    const ordBody = (await ordRes.json()) as { order_no: string; status: string };
    expect(ordRes.status, JSON.stringify(ordBody)).toBe(200);
    expect(ordBody.status).toBe('upstream_pending');

    const upRow = await db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, ordBody.order_no))
      .get();
    expect(upRow).toBeDefined();
    if (!upRow) return;

    const whRes = await sendUpstreamDeliveredWebhook(
      sourceId,
      whSecret,
      upRow.idempotencyOutTradeNo,
      ['N5-C1', 'N5-C2', 'N5-C3'],
      15
    );
    expect(whRes.status, JSON.stringify(await whRes.clone().json())).toBe(200);

    const [u1After, u2After, orderAfter] = await Promise.all([
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u1)).get(),
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u2)).get(),
      db.select().from(orders).where(eq(orders.orderNo, ordBody.order_no)).get(),
    ]);
    expect(u2After?.balance).toBe(0);
    expect(u1After?.balance).toBe(3);
    expect(orderAfter?.status).toBe('delivered');
    expect(orderAfter?.commissionAmount).toBe(3);

    const ledgers = await db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, ordBody.order_no));
    expect(ledgers.some((l) => l.beneficiaryAgentId === a2.id)).toBe(false);
    expect(ledgers.map((l) => [l.beneficiaryAgentId, l.amount])).toEqual([[a1.id, 3]]);
  });

  it('D1-SETTLEMENT-SYNC-VS-ASYNC-PRECISION Web 异步支付同步与异步出卡极差零偏差且站长自购不虚增营收', async () => {
    const whSecret = 'wh-sync-async-secret';
    const epayKey = 'epay-sync-async-key';
    const {
      adminToken: admToken,
      sourceId,
      categoryId,
    } = await initSiteAndCreateUpstream('d1-syncasync-admin@example.test', whSecret);
    const db = createDb(getRuntime().d1);

    await db
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '测试易支付',
        description: '同步异步对账测试',
        enabled: 1,
        configJson: JSON.stringify({
          key: epayKey,
          pid: 'd1-settle-pid',
          api_url: 'https://epay.example.test',
        }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: {
          enabled: 1,
          configJson: JSON.stringify({
            key: epayKey,
            pid: 'd1-settle-pid',
            api_url: 'https://epay.example.test',
          }),
        },
      });

    const regAgent = async (email: string, balance: number, tenantSlug?: string) => {
      const path = tenantSlug ? `http://${tenantSlug}.localhost/api/auth/register` : '/api/auth/register';
      const res = await post(path, { email, password: 'LocalD1Password123!' });
      const body = (await res.json()) as { token: string; user: { id: number } };
      expect(res.status, JSON.stringify(body)).toBe(200);
      await db.update(users).set({ role: 'agent', balance }).where(eq(users.id, body.user.id));
      return { token: body.token, userId: body.user.id };
    };

    const u1 = await regAgent('sa-l1@example.test', 0);
    const [t1, t2, t3] = await db
      .insert(agentTiers)
      .values([
        { code: 'sa_1', name: 'SA-L1', discountRate: 0.7 },
        { code: 'sa_2', name: 'SA-L2', discountRate: 0.8 },
        { code: 'sa_3', name: 'SA-L3', discountRate: 0.85 },
      ])
      .returning();

    const [a1] = await db
      .insert(agents)
      .values({
        userId: u1.userId,
        tierId: t1.id,
        ancestorPath: '/',
        slug: 'sa-l1',
        brandName: 'SA-L1',
        apiKey: 'ak-sa-1',
        status: 'active',
      })
      .returning();
    const u2 = await regAgent('sa-l2@example.test', 100);
    const [a2] = await db
      .insert(agents)
      .values({
        userId: u2.userId,
        tierId: t2.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 'sa-l2',
        brandName: 'SA-L2',
        apiKey: 'ak-sa-2',
        status: 'active',
      })
      .returning();
    const u3 = await regAgent('sa-l3@example.test', 0, 'sa-l2');
    await db.insert(agents).values({
      userId: u3.userId,
      tierId: t3.id,
      parentAgentId: a2.id,
      ancestorPath: `/${a1.id}/${a2.id}/`,
      slug: 'sa-l3',
      brandName: 'SA-L3',
      apiKey: 'ak-sa-3',
      status: 'active',
    });

    // 商品 A：本地同步发卡
    const [syncProd] = await db
      .insert(products)
      .values({
        categoryId,
        slug: 'sa-sync-prod',
        title: '同步卡密小数商品',
        basePrice: 10.05,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 10.05 }]),
      })
      .returning();
    const importRes = await post(
      `/api/admin/products/${syncProd.id}/cards`,
      { lines: 'SA-C1\nSA-C2\nSA-C3' },
      { Authorization: `Bearer ${admToken}` }
    );
    expect(importRes.status).toBe(200);

    // 商品 B：上游异步出卡
    const [asyncProd] = await db
      .insert(products)
      .values({
        categoryId,
        slug: 'sa-async-prod',
        title: '异步上游小数商品',
        basePrice: 10.05,
        stockMode: 'upstream',
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 10.05 }]),
      })
      .returning();
    await db.insert(productUpstreamBindings).values({
      productId: asyncProd.id,
      specId: 'default',
      sourceId,
      upstreamItemId: 'UP-ITEM-SA',
      upstreamSpecId: 'default',
      fulfillmentMode: 'upstream_only',
      cachedCost: 5,
      cachedStock: 100,
      isEnabled: 1,
    });

    const placeEpayAtL2 = async (productId: number, token: string, email: string, key: string) => {
      const res = await post(
        'http://sa-l2.localhost/api/orders',
        {
          product_id: productId,
          quantity: 3,
          contact_email: email,
          payment_method: 'epay',
          idempotency_key: key,
        },
        { Authorization: `Bearer ${token}` }
      );
      const body = (await res.json()) as {
        order: { order_no: string; total_amount: number };
        payment_intent?: { intent_no: string; pay_amount: number };
      };
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body;
    };

    // 1. L3 在 L2 分站走 epay 买本地同步出卡商品（25.62）
    const syncOrd = await placeEpayAtL2(syncProd.id, u3.token, 'sa-l3@example.test', 'sa-sync-1');
    expect(syncOrd.order.total_amount).toBe(25.62);
    const syncPay = await sendEpayWebhook(
      syncOrd.payment_intent?.intent_no || '',
      'EPAY-SA-SYNC',
      '25.62',
      epayKey
    );
    expect(await syncPay.text()).toBe('success');

    // 2. L3 在 L2 分站走 epay 买上游异步出卡商品（25.62）
    const asyncOrd = await placeEpayAtL2(asyncProd.id, u3.token, 'sa-l3@example.test', 'sa-async-1');
    expect(asyncOrd.order.total_amount).toBe(25.62);
    const asyncPay = await sendEpayWebhook(
      asyncOrd.payment_intent?.intent_no || '',
      'EPAY-SA-ASYNC',
      '25.62',
      epayKey
    );
    expect(await asyncPay.text()).toBe('success');

    const upL3 = await db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, asyncOrd.order.order_no))
      .get();
    expect(upL3).toBeDefined();
    if (!upL3) return;
    const whL3 = await sendUpstreamDeliveredWebhook(
      sourceId,
      whSecret,
      upL3.idempotencyOutTradeNo,
      ['SA-A1', 'SA-A2', 'SA-A3'],
      15
    );
    expect(whL3.status).toBe(200);

    const syncLedgers = await db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, syncOrd.order.order_no));
    const asyncLedgers = await db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, asyncOrd.order.order_no));
    expect(syncLedgers.map((l) => [l.beneficiaryAgentId, l.amount])).toEqual([
      [a2.id, 1.5],
      [a1.id, 3],
    ]);
    expect(asyncLedgers.map((l) => [l.beneficiaryAgentId, l.amount])).toEqual([
      [a2.id, 1.5],
      [a1.id, 3],
    ]);

    // 3. L2 站长在自己分站以余额自购上游异步出卡商品（24.12）：应走 b2b_api 给 L1 派 3.00，L2 不自增余额也不虚增 totalRevenue
    const selfOrdRes = await post(
      'http://sa-l2.localhost/api/orders',
      {
        product_id: asyncProd.id,
        quantity: 3,
        contact_email: 'sa-l2@example.test',
        payment_method: 'balance',
        idempotency_key: 'sa-self-1',
      },
      { Authorization: `Bearer ${u2.token}` }
    );
    const selfOrdBody = (await selfOrdRes.json()) as { order: { order_no: string; total_amount: number } };
    expect(selfOrdRes.status, JSON.stringify(selfOrdBody)).toBe(200);
    expect(selfOrdBody.order.total_amount).toBe(24.12);

    const upSelf = await db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, selfOrdBody.order.order_no))
      .get();
    expect(upSelf).toBeDefined();
    if (!upSelf) return;
    const whSelf = await sendUpstreamDeliveredWebhook(
      sourceId,
      whSecret,
      upSelf.idempotencyOutTradeNo,
      ['SA-S1', 'SA-S2', 'SA-S3'],
      15
    );
    expect(whSelf.status).toBe(200);

    const selfLedgers = await db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, selfOrdBody.order.order_no));
    expect(selfLedgers.map((l) => [l.beneficiaryAgentId, l.rewardType, l.amount])).toEqual([
      [a1.id, 'b2b_wholesale_spread', 3],
    ]);
    const a2After = await db.select().from(agents).where(eq(agents.id, a2.id)).get();
    expect(a2After?.totalRevenue).toBe(0);
    const u1After = await db.select().from(users).where(eq(users.id, u1.userId)).get();
    expect(u1After?.balance).toBe(9);
  });

  it('D1-NO-FALSE-B2B-ON-MAIN-FLASH-SALE 下级代理在主站购买秒杀价上游异步商品绝不误派上级极差', async () => {
    const whSecret = 'wh-flash-secret';
    const { sourceId, categoryId } = await initSiteAndCreateUpstream('d1-flash-admin@example.test', whSecret);
    const db = createDb(getRuntime().d1);

    const regAgent = async (email: string, balance: number) => {
      const res = await post('/api/auth/register', { email, password: 'LocalD1Password123!' });
      const body = (await res.json()) as { token: string; user: { id: number } };
      expect(res.status, JSON.stringify(body)).toBe(200);
      await db.update(users).set({ role: 'agent', balance }).where(eq(users.id, body.user.id));
      return { token: body.token, userId: body.user.id };
    };
    const u1 = await regAgent('fl-l1@example.test', 0);
    const u2 = await regAgent('fl-l2@example.test', 200);

    const [t1, t2] = await db
      .insert(agentTiers)
      .values([
        { code: 'fl_1', name: 'FL-L1', discountRate: 0.7 },
        { code: 'fl_2', name: 'FL-L2', discountRate: 0.8 },
      ])
      .returning();
    const [a1] = await db
      .insert(agents)
      .values({
        userId: u1.userId,
        tierId: t1.id,
        ancestorPath: '/',
        slug: 'fl-l1',
        brandName: 'FL-L1',
        apiKey: 'ak-fl-1',
        status: 'active',
      })
      .returning();
    await db.insert(agents).values({
      userId: u2.userId,
      tierId: t2.id,
      parentAgentId: a1.id,
      ancestorPath: `/${a1.id}/`,
      slug: 'fl-l2',
      brandName: 'FL-L2',
      apiKey: 'ak-fl-2',
      status: 'active',
    });

    const [prod] = await db
      .insert(products)
      .values({
        categoryId,
        slug: 'fl-async-prod',
        title: '主站秒杀上游商品',
        basePrice: 100,
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 10,
        stockMode: 'upstream',
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 100 }]),
      })
      .returning();
    await db.insert(productUpstreamBindings).values({
      productId: prod.id,
      specId: 'default',
      sourceId,
      upstreamItemId: 'UP-ITEM-FL',
      upstreamSpecId: 'default',
      fulfillmentMode: 'upstream_only',
      cachedCost: 30,
      cachedStock: 100,
      isEnabled: 1,
    });

    const ordRes = await post(
      '/api/orders',
      {
        product_id: prod.id,
        quantity: 1,
        contact_email: 'fl-l2@example.test',
        payment_method: 'balance',
        idempotency_key: 'fl-main-1',
      },
      { Authorization: `Bearer ${u2.token}` }
    );
    const ordBody = (await ordRes.json()) as { order: { order_no: string; total_amount: number } };
    expect(ordRes.status, JSON.stringify(ordBody)).toBe(200);
    expect(ordBody.order.total_amount).toBe(60);

    const upRow = await db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, ordBody.order.order_no))
      .get();
    expect(upRow).toBeDefined();
    if (!upRow) return;
    const whRes = await sendUpstreamDeliveredWebhook(
      sourceId,
      whSecret,
      upRow.idempotencyOutTradeNo,
      ['FL-C1'],
      30
    );
    expect(whRes.status).toBe(200);

    const [l1User, ordAfter, ledgers] = await Promise.all([
      db.select({ balance: users.balance }).from(users).where(eq(users.id, u1.userId)).get(),
      db.select().from(orders).where(eq(orders.orderNo, ordBody.order.order_no)).get(),
      db.select().from(commissionLedger).where(eq(commissionLedger.orderNo, ordBody.order.order_no)),
    ]);
    expect(ordAfter?.status).toBe('delivered');
    expect(ordAfter?.commissionAmount).toBe(0);
    expect(l1User?.balance).toBe(0);
    expect(ledgers).toHaveLength(0);
  });

  it('D1-WITHDRAWAL-PAID-VS-COMMISSION-RACE 提现打款审批与新分润并发抢核销欠款无双扣且资金守恒', async () => {
    const setup = await post('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-wdpaid-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '提现打款竞态站',
    });
    const setupBody = (await setup.json()) as { token: string };
    expect(setup.status).toBe(200);

    const db = createDb(getRuntime().d1);
    const reg = await post('/api/auth/register', {
      email: 'wdpaid-agent@example.test',
      password: 'LocalD1Password123!',
    });
    const agBody = (await reg.json()) as { user: { id: number } };
    expect(reg.status).toBe(200);
    const agentUid = agBody.user.id;
    await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, agentUid));

    const [tier] = await db
      .insert(agentTiers)
      .values({ code: 'wdp_t1', name: 'WDP1', discountRate: 0.8 })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        userId: agentUid,
        tierId: tier.id,
        ancestorPath: '/',
        slug: 'wdp-shop',
        brandName: 'WDP',
        apiKey: 'ak-wdp',
        status: 'active',
      })
      .returning();

    const [grp] = await db.insert(categoryGroups).values({ slug: 'wdp-g', name: 'G' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'wdp-c', name: 'C' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'wdp-p', title: 'P', basePrice: 100 })
      .returning();

    const [wd] = await db
      .insert(agentWithdrawals)
      .values({
        agentId: agent.id,
        userId: agentUid,
        amount: 50,
        feeRate: 0,
        feeAmount: 0,
        netAmount: 50,
        channel: 'alipay',
        accountInfo: 'wdp@alipay.com',
        accountName: '竞态收款',
        status: 'pending',
      })
      .returning();

    await db.insert(refundCommissionRecoveries).values({
      orderNo: 'ORD-WDP-REC',
      beneficiaryAgentId: agent.id,
      userId: agentUid,
      assessedAmount: 15,
      recoveredAmount: 0,
      receivableAmount: 15,
    });

    await db.insert(orders).values({
      orderNo: 'ORD-WDP-COMM',
      agentId: agent.id,
      contactEmail: 'b@example.test',
      productId: prod.id,
      productTitle: 'P',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      status: 'processing',
    });

    const [paidHttp, commRes] = await Promise.all([
      getRuntime().worker.fetch(`/api/admin/withdrawals/${wd.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${setupBody.token}`,
        },
        body: JSON.stringify({ action: 'paid', admin_note: '并发打款' }),
      }),
      postAgentCommissions(db, {
        orderNo: 'ORD-WDP-COMM',
        amount: 20,
        postings: [
          {
            orderNo: 'ORD-WDP-COMM',
            userId: agentUid,
            beneficiaryAgentId: agent.id,
            sourceAgentId: agent.id,
            hopDistance: 0,
            rewardType: 'direct_sale',
            amount: 20,
            revenue: 100,
            walletNote: '并发分润',
            note: '并发分润',
          },
        ],
      }),
    ]);

    expect(paidHttp.status, JSON.stringify(await paidHttp.clone().json())).toBe(200);
    expect(commRes.applied).toBe(true);

    const recAfter = await db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, 'ORD-WDP-REC'))
      .get();
    expect(recAfter?.receivableAmount).toBe(0);
    expect(recAfter?.recoveredAmount).toBe(15);

    const [wdAfter, userAfter, ledgers] = await Promise.all([
      db.select().from(agentWithdrawals).where(eq(agentWithdrawals.id, wd.id)).get(),
      db.select({ balance: users.balance }).from(users).where(eq(users.id, agentUid)).get(),
      db.select().from(commissionLedger).where(eq(commissionLedger.beneficiaryAgentId, agent.id)),
    ]);

    // 提现原净额 50 + 新入账分润 20 - 欠款核销 15 = 总可支配资金 55，不会双扣
    expect(addMoney(wdAfter?.netAmount ?? 0, userAfter?.balance ?? 0)).toBe(55);
    const reversalSum = ledgers
      .filter((l) => l.rewardType === 'refund_reversal')
      .reduce((sum, l) => addMoney(sum, l.amount), 0);
    expect(reversalSum).toBe(-15);
  });
});
