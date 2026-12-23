import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  orderRefunds,
  orders,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  rechargeCdks,
  refundCommissionRecoveries,
  users,
  walletEvents,
  walletTransactions,
} from '../../worker/db/schema/index';
import { createDb } from '../../worker/infra/db';
import { D1_TEST_SETUP_SECRET, type D1Harness, startD1Harness } from './runtime-harness';

const email = 'd1-buyer@example.test';
const epayKey = 'only-for-local-d1-epay';
const stockLines = ['D1-GATE-CARD-A', 'D1-GATE-CARD-B'];

describe('workerd D1', () => {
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

  async function request(path: string, data?: unknown, token?: string, options?: { fault?: string }) {
    return getRuntime().worker.fetch(path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options?.fault ? { 'X-D1-Test-Fault': options.fault } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }

  function getDb() {
    return createDb(getRuntime().d1);
  }

  async function member(balance: number) {
    const response = await request('/api/auth/register', { email, password: 'LocalD1Password123!' });
    const body = (await response.json()) as { token: string; user: { id: number } };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.token).toBeTypeOf('string');
    await getDb().update(users).set({ balance }).where(eq(users.id, body.user.id));
    return { id: body.user.id, token: body.token };
  }

  async function adminToken() {
    const response = await request('/api/setup/initialize', {
      setup_secret: D1_TEST_SETUP_SECRET,
      admin_email: 'd1-admin@example.test',
      admin_password: 'LocalD1AdminPassword123!',
      admin_display_name: '测试管理员',
      brand_name: '测试站',
    });
    const body = (await response.json()) as { token: string };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.token).toBeTypeOf('string');
    return body.token;
  }

  async function product(administrator?: string) {
    const db = getDb();
    const [group] = await db.insert(categoryGroups).values({ slug: 'gate', name: '测试组' }).returning();
    const [category] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'gate', name: '测试分类' })
      .returning();
    const [item] = await db
      .insert(products)
      .values({ categoryId: category.id, slug: 'gate', title: '测试商品', basePrice: 30 })
      .returning();
    if (administrator) {
      const response = await request(
        `/api/admin/products/${item.id}/cards`,
        { lines: stockLines.join('\n') },
        administrator
      );
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      expect(result).toMatchObject({ imported: 2 });
      const cards = await db.select().from(productCards).where(eq(productCards.productId, item.id));
      expect(cards).toHaveLength(2);
      expect(new Set(cards.map((card) => card.credentialFingerprint)).size).toBe(2);
      for (const card of cards) {
        expect(card.credentialFingerprint).toBeTruthy();
        expect(stockLines).not.toContain(card.cardContent);
      }
    }
    return item.id;
  }

  function balancePurchase(productId: number, token: string, key: string, options?: { fault?: string }) {
    return request(
      '/api/orders',
      { product_id: productId, contact_email: email, payment_method: 'balance', idempotency_key: key },
      token,
      options
    );
  }

  async function seedPayment(userId: number, intentNo = 'D1-GATE-INTENT') {
    await getDb().insert(paymentIntents).values({
      intentNo,
      bizType: 'wallet_recharge',
      bizRef: intentNo,
      userId,
      provider: 'epay',
      amountCny: 30,
      payAmount: 30,
      expiresAt: '2099-01-01 00:00:00',
    });
    return intentNo;
  }

  async function completePayment(intentNo: string, options?: { fault?: string; tradeNo?: string }) {
    return request(
      '/__test/complete-payment',
      {
        intentNo,
        receipt: {
          provider: 'epay',
          currency: 'CNY',
          tradeNo: options?.tradeNo ?? 'D1-GATE-TRADE',
          amountMinor: 3000,
        },
        originUrl: '',
      },
      undefined,
      options
    );
  }

  async function wallet(userId: number) {
    const db = getDb();
    const [user] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
    const ledger = await db
      .select({
        type: walletTransactions.type,
        amount: walletTransactions.amount,
        balanceAfter: walletTransactions.balanceAfter,
        refNo: walletTransactions.refNo,
      })
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, userId))
      .orderBy(walletTransactions.id);
    return { balance: user?.balance, ledger };
  }

  it('D1-BASELINE 全新 workerd D1 绑定应用仓库基线', async () => {
    const response = await request('/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ runtime: 'cloudflare-workers-edge' });
    expect(await getDb().select().from(walletTransactions)).toEqual([]);
    expect(await getDb().select().from(paymentIntents)).toEqual([]);
  });

  it('D1-DEBIT-RACE 两笔订单竞争余额，仅成功方扣款、记账和交付', async () => {
    const administrator = await adminToken();
    const buyer = await member(40);
    const productId = await product(administrator);
    const purchase = (key: string) => balancePurchase(productId, buyer.token, key);
    const responses = await Promise.all([purchase('d1-debit-race-a'), purchase('d1-debit-race-b')]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 402]);
    const rows = await getDb().select().from(orders);
    expect(rows).toHaveLength(1);
    expect(rows.filter((order) => order.status === 'delivered')).toHaveLength(1);
    const winner = rows.find((order) => order.status === 'delivered');
    expect(await wallet(buyer.id)).toEqual({
      balance: 10,
      ledger: [{ type: 'order_pay', amount: -30, balanceAfter: 10, refNo: winner?.orderNo }],
    });
    const cards = await getDb().select().from(productCards);
    expect(cards.filter((card) => card.status === 'sold')).toHaveLength(1);
  });

  it('D1-RETAIL-LOST-DEBIT-RESPONSE 零售扣款回执丢失后原单交付且重放只扣款一次', async () => {
    const administrator = await adminToken();
    const buyer = await member(70);
    const productId = await product(administrator);
    const key = 'd1-retail-lost-debit-response';
    const first = await balancePurchase(productId, buyer.token, key, { fault: 'lose-order-debit-response' });
    expect(first.headers.get('X-D1-Test-Fault-Hits')).toBe('1');
    const body = (await first.json()) as {
      order: { order_no: string; public_order_no: string; delivered_payload: string };
    };
    expect(first.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      balance: 40,
      order: { status: 'delivered', total_amount: 30, payment_method: 'balance' },
    });
    expect(body.order.order_no).toBeTruthy();
    expect(body.order.public_order_no).toBeTruthy();
    expect(stockLines).toContain(body.order.delivered_payload);

    const replay = await balancePurchase(productId, buyer.token, key);
    const replayBody = await replay.json();
    expect(replay.status, JSON.stringify(replayBody)).toBe(200);
    expect(replayBody).toMatchObject({
      balance: 40,
      idempotent_replay: true,
      order: {
        order_no: body.order.order_no,
        public_order_no: body.order.public_order_no,
        status: 'delivered',
        total_amount: 30,
        payment_method: 'balance',
        delivered_payload: body.order.delivered_payload,
      },
    });

    const db = getDb();
    const orderNo = body.order.order_no;
    expect(await wallet(buyer.id)).toEqual({
      balance: 40,
      ledger: [{ type: 'order_pay', amount: -30, balanceAfter: 40, refNo: orderNo }],
    });
    expect(await db.select().from(walletEvents)).toEqual([
      expect.objectContaining({ eventKey: JSON.stringify(['balance-order-debit', orderNo]), amount: -30 }),
    ]);
    expect(await db.select().from(orders)).toEqual([
      expect.objectContaining({ orderNo, status: 'delivered', userId: buyer.id, idempotencyKey: key }),
    ]);
    const stock = await db
      .select({ status: productCards.status, orderNo: productCards.orderNo })
      .from(productCards);
    expect(stock).toHaveLength(stockLines.length);
    expect(stock).toEqual(
      expect.arrayContaining([
        { status: 'sold', orderNo },
        { status: 'available', orderNo: null },
      ])
    );
  });

  it('D1-RETAIL-INSUFFICIENT 零售余额不足不产生扣款或占用库存', async () => {
    const administrator = await adminToken();
    const buyer = await member(29);
    const productId = await product(administrator);
    const response = await balancePurchase(productId, buyer.token, 'd1-retail-insufficient');
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(402);
    expect(body).toMatchObject({ ok: false, code: 'INSUFFICIENT_BALANCE' });
    expect(body).not.toHaveProperty('order');

    const db = getDb();
    expect(await wallet(buyer.id)).toEqual({ balance: 29, ledger: [] });
    expect(await db.select().from(walletEvents)).toEqual([]);
    expect(await db.select().from(orders)).toEqual([]);
    expect(await db.select().from(paymentIntents)).toEqual([]);
    expect(
      await db.select({ status: productCards.status, orderNo: productCards.orderNo }).from(productCards)
    ).toEqual(stockLines.map(() => ({ status: 'available', orderNo: null })));
  });

  it('D1-CDK-RACE 并发兑换同一张卡仅增加一次余额并写一条流水', async () => {
    const buyer = await member(5);
    const code = 'D1-GATE-REDEEM';
    await getDb().insert(rechargeCdks).values({ code, amount: 30 });
    const responses = await Promise.all([
      request('/api/account/redeem-cdk', { code }, buyer.token),
      request('/api/account/redeem-cdk', { code }, buyer.token),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await wallet(buyer.id)).toEqual({
      balance: 35,
      ledger: [{ type: 'cdk', amount: 30, balanceAfter: 35, refNo: code }],
    });
    const [cdk] = await getDb().select().from(rechargeCdks);
    expect(cdk).toMatchObject({ status: 'used', usedByUserId: buyer.id });
  });

  it('D1-PAYMENT-REPLAY 并发网关回调与跨支付单重复流水只入账一次', async () => {
    const buyer = await member(5);
    const intentNo = await seedPayment(buyer.id);
    const duplicate = await seedPayment(buyer.id, 'D1-GATE-OTHER-INTENT');
    await getDb()
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '本地测试网关',
        description: '仅用于本地 D1 门禁',
        enabled: 1,
        configJson: JSON.stringify({ key: epayKey, pid: 'd1-fixture' }),
      });
    const notify = (outTradeNo: string) => {
      const params = {
        out_trade_no: outTradeNo,
        trade_no: 'D1-GATE-TRADE',
        trade_status: 'TRADE_SUCCESS',
        money: '30.00',
        pid: 'd1-fixture',
      };
      const signingInput = Object.entries(params)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join('&');
      const sign = createHash('md5').update(`${signingInput}${epayKey}`).digest('hex');
      return request('/api/payments/webhook/epay', { ...params, sign });
    };
    const responses = await Promise.all([notify(intentNo), notify(intentNo)]);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(['success', 'success']);
    expect((await notify(duplicate)).status).toBe(400);
    const intents = await getDb().select().from(paymentIntents);
    const paid = intents.filter((intent) => intent.status === 'paid');
    expect(paid).toHaveLength(1);
    expect(paid[0].fulfillStatus).toBe('done');
    expect(await wallet(buyer.id)).toEqual({
      balance: 35,
      ledger: [{ type: 'recharge', amount: 30, balanceAfter: 35, refNo: paid[0].intentNo }],
    });
    expect(await getDb().select().from(walletEvents)).toHaveLength(1);
  });

  it('D1-REFUND-ROLLBACK 退款记账失败不会提前结单，重试并发请求只退款一次', async () => {
    const administrator = await adminToken();
    const buyer = await member(5);
    const productId = await product();
    const orderNo = 'D1-GATE-REFUND';
    await getDb().insert(orders).values({
      orderNo,
      userId: buyer.id,
      contactEmail: email,
      productId,
      productTitle: '本地退款测试',
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      status: 'delivered',
    });
    const refund = () => request(`/api/admin/orders/${orderNo}/refund`, { restock: false }, administrator);
    await getRuntime()
      .d1.prepare(
        `CREATE TRIGGER d1_gate_reject_refund BEFORE INSERT ON wallet_transactions
       WHEN NEW.type = 'refund' BEGIN SELECT RAISE(ABORT, 'd1-gate-forced-refund-failure'); END`
      )
      .run();
    const failed = await refund();
    expect(failed.status).toBe(500);
    expect(await wallet(buyer.id)).toEqual({ balance: 5, ledger: [] });
    const [before] = await getDb().select().from(orders);
    expect(before.status).toBe('delivered');
    const [pending] = await getDb().select().from(orderRefunds);
    expect(pending).toMatchObject({ status: 'ready' });

    await getRuntime().d1.prepare('DROP TRIGGER d1_gate_reject_refund').run();
    const responses = await Promise.all([refund(), refund()]);
    expect(responses.some((response) => response.status === 200)).toBe(true);
    for (const response of responses) expect([200, 409]).toContain(response.status);
    const [after] = await getDb().select().from(orders);
    expect(after.status).toBe('refunded');
    const [completed] = await getDb().select().from(orderRefunds);
    expect(completed).toMatchObject({ status: 'succeeded' });
    expect(await wallet(buyer.id)).toEqual({
      balance: 35,
      ledger: [{ type: 'refund', amount: 30, balanceAfter: 35, refNo: orderNo }],
    });
  });

  it('D1-LEASE-FENCE 租约被接管后，原任务不能入账或覆盖新任务的状态', async () => {
    const buyer = await member(5);
    const intentNo = await seedPayment(buyer.id);
    const { d1 } = getRuntime();
    await d1
      .prepare(
        `CREATE TABLE runtime_lease_checkpoints (owner TEXT PRIMARY KEY, token TEXT NOT NULL, resume INTEGER DEFAULT 0)`
      )
      .run();
    const awaitCheckpoint = async (owner: string) => {
      const statement = d1.prepare('SELECT token FROM runtime_lease_checkpoints WHERE owner = ?').bind(owner);
      const deadline = Date.now() + 10_000;
      do {
        const token = await statement.first<string>('token');
        if (token) return token;
        await wait(20);
      } while (Date.now() < deadline);
      throw new Error(`D1 未记录履约任务 ${owner} 的等待点`);
    };
    const resume = (owner: string) =>
      d1.prepare('UPDATE runtime_lease_checkpoints SET resume = 1 WHERE owner = ?').bind(owner).run();

    const original = completePayment(intentNo, { fault: 'pause-lease-a' });
    let replacement: ReturnType<typeof request> | undefined;
    try {
      const originalToken = await awaitCheckpoint('A');
      await getDb()
        .update(paymentIntents)
        .set({ fulfillLeaseUntil: '2000-01-01 00:00:00' })
        .where(eq(paymentIntents.intentNo, intentNo));
      replacement = request('/__test/recover-payment', { intentNo }, undefined, { fault: 'pause-lease-b' });
      const replacementToken = await awaitCheckpoint('B');
      expect(replacementToken).not.toBe(originalToken);

      await resume('A');
      const late = await original;
      expect(late.status).toBe(200);
      expect(await late.json()).toMatchObject({ result: { ok: false }, faultHits: 1 });
      const [inProgress] = await getDb().select().from(paymentIntents);
      expect(inProgress).toMatchObject({
        status: 'paid',
        fulfillStatus: 'processing',
        fulfillLeaseToken: replacementToken,
      });
      expect(await wallet(buyer.id)).toEqual({ balance: 5, ledger: [] });
      expect(await getDb().select().from(walletEvents)).toEqual([]);

      await resume('B');
      expect(await (await replacement).json()).toMatchObject({ result: true, faultHits: 1 });
    } finally {
      await d1.prepare('UPDATE runtime_lease_checkpoints SET resume = 1').run();
      await Promise.allSettled([original, replacement]);
    }
    const [done] = await getDb().select().from(paymentIntents);
    expect(done).toMatchObject({ status: 'paid', fulfillStatus: 'done', fulfillLeaseToken: null });
    expect(await wallet(buyer.id)).toEqual({
      balance: 35,
      ledger: [{ type: 'recharge', amount: 30, balanceAfter: 35, refNo: intentNo }],
    });
  });

  it('D1-BATCH-ROLLBACK 账本写入失败会回滚余额和事件，重试可以完成入账', async () => {
    const buyer = await member(5);
    const intentNo = await seedPayment(buyer.id);
    await getRuntime()
      .d1.prepare(
        `CREATE TRIGGER d1_gate_reject_post BEFORE INSERT ON wallet_transactions
       WHEN NEW.type = 'recharge' BEGIN SELECT RAISE(ABORT, 'd1-gate-forced-ledger-failure'); END`
      )
      .run();

    const attempt = await completePayment(intentNo);
    expect(await attempt.json()).toMatchObject({ ok: false });
    expect(await wallet(buyer.id)).toEqual({ balance: 5, ledger: [] });
    expect(await getDb().select().from(walletEvents)).toEqual([]);
    const [failed] = await getDb().select().from(paymentIntents);
    expect(failed).toMatchObject({ status: 'paid', fulfillStatus: 'failed' });
    await getRuntime().d1.prepare('DROP TRIGGER d1_gate_reject_post').run();

    const recovery = await request('/__test/recover-payment', { intentNo });
    expect(await recovery.json()).toBe(true);
    expect(await wallet(buyer.id)).toEqual({
      balance: 35,
      ledger: [{ type: 'recharge', amount: 30, balanceAfter: 35, refNo: intentNo }],
    });
  });

  it('D1-ZERO-ROW 余额更新命中零行时不产生流水或已履约终态', async () => {
    const buyer = await member(5);
    const intentNo = await seedPayment(buyer.id);
    await getRuntime()
      .d1.prepare(
        `CREATE TRIGGER d1_gate_skip_balance BEFORE UPDATE OF balance ON users
         WHEN NEW.id = ${buyer.id} BEGIN SELECT RAISE(IGNORE); END`
      )
      .run();

    const attempt = await completePayment(intentNo);
    expect(await attempt.json()).toMatchObject({ ok: false });
    expect(await wallet(buyer.id)).toEqual({ balance: 5, ledger: [] });
    expect(await getDb().select().from(walletEvents)).toEqual([]);
    const [failed] = await getDb().select().from(paymentIntents);
    expect(failed).toMatchObject({ status: 'paid', fulfillStatus: 'failed' });
  });

  it('D1-LOST-RESPONSE D1 已提交但响应丢失后，重放只保留一条入账记录', async () => {
    const buyer = await member(5);
    const intentNo = await seedPayment(buyer.id);
    const attempt = await completePayment(intentNo, { fault: 'lose-batch-response' });
    expect(await attempt.json()).toMatchObject({ result: { ok: false }, faultHits: 1 });
    const expected = {
      balance: 35,
      ledger: [{ type: 'recharge', amount: 30, balanceAfter: 35, refNo: intentNo }],
    };
    expect(await wallet(buyer.id)).toEqual(expected);
    expect(await getDb().select().from(walletEvents)).toHaveLength(1);
    const replay = await completePayment(intentNo);
    expect(await replay.json()).toMatchObject({ ok: true });
    expect(await wallet(buyer.id)).toEqual(expected);
    expect(await getDb().select().from(walletEvents)).toHaveLength(1);
    const [done] = await getDb().select().from(paymentIntents);
    expect(done).toMatchObject({ status: 'paid', fulfillStatus: 'done' });
  });

  it('D1-REFUND-ZERO-ROW-SKIP 余额更新命中零行时整批原子回滚不提前结单', async () => {
    const administrator = await adminToken();
    const buyer = await member(5);
    const productId = await product();
    const orderNo = 'D1-GATE-REFUND-ZERO';
    await getDb().insert(orders).values({
      orderNo,
      userId: buyer.id,
      contactEmail: email,
      productId,
      productTitle: '零行跳过退款测试',
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      status: 'delivered',
    });

    await getRuntime()
      .d1.prepare(
        `CREATE TRIGGER d1_gate_skip_refund_balance BEFORE UPDATE OF balance ON users
         WHEN NEW.id = ${buyer.id} BEGIN SELECT RAISE(IGNORE); END`
      )
      .run();

    const failed = await request(`/api/admin/orders/${orderNo}/refund`, { restock: false }, administrator);
    expect(failed.status).toBe(500);
    expect(await wallet(buyer.id)).toEqual({ balance: 5, ledger: [] });
    expect(await getDb().select().from(walletEvents)).toEqual([]);
    const [orderRow] = await getDb().select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderRow.status).toBe('delivered');
    const [refundRow] = await getDb().select().from(orderRefunds).where(eq(orderRefunds.orderNo, orderNo));
    expect(refundRow.status).toBe('ready');
  });

  it('D1-RECEIVABLE-COMMISSION-OFFSET 并发新订单分润按序自动核销历史退款欠款且 7 项巡检全绿', async () => {
    const administrator = await adminToken();
    const db = getDb();
    const regBuyer = await request('/api/auth/register', {
      email: 'd1-off-buyer@example.test',
      password: 'LocalD1Password123!',
    });
    const buyerId = ((await regBuyer.json()) as { user: { id: number } }).user.id;
    const regL1 = await request('/api/auth/register', {
      email: 'd1-off-l1@example.test',
      password: 'LocalD1Password123!',
    });
    const l1UserId = ((await regL1.json()) as { user: { id: number } }).user.id;
    const regL2 = await request('/api/auth/register', {
      email: 'd1-off-l2@example.test',
      password: 'LocalD1Password123!',
    });
    const l2UserId = ((await regL2.json()) as { user: { id: number } }).user.id;

    await db.update(users).set({ balance: 0 }).where(eq(users.id, buyerId));
    await db.update(users).set({ role: 'agent', balance: 8 }).where(eq(users.id, l1UserId));
    await db.update(users).set({ role: 'agent', balance: 500 }).where(eq(users.id, l2UserId));
    await db.insert(walletTransactions).values([
      { userId: l1UserId, type: 'recharge', amount: 8, balanceAfter: 8, refNo: 'INIT-L1', note: '初始' },
      { userId: l2UserId, type: 'recharge', amount: 500, balanceAfter: 500, refNo: 'INIT-L2', note: '初始' },
    ]);

    const [t1] = await db
      .insert(agentTiers)
      .values({ code: 'd1_off_t1', name: 'L1', discountRate: 0.7 })
      .returning();
    const [t2] = await db
      .insert(agentTiers)
      .values({ code: 'd1_off_t2', name: 'L2', discountRate: 0.8 })
      .returning();
    const [a1] = await db
      .insert(agents)
      .values({
        userId: l1UserId,
        tierId: t1.id,
        slug: 'd1-off-l1',
        brandName: 'L1',
        apiKey: 'ak-d1-off-l1',
        totalCommission: 20,
        status: 'active',
      })
      .returning();
    const l2Key = 'ah_d1_off_l2_secret';
    await db.insert(agents).values({
      userId: l2UserId,
      tierId: t2.id,
      parentAgentId: a1.id,
      ancestorPath: `/${a1.id}/`,
      slug: 'd1-off-l2',
      brandName: 'L2',
      apiKey: 'ak-d1-off-l2',
      apiKeyHash: createHash('sha256').update(l2Key).digest('hex'),
      status: 'active',
    });

    const [grp] = await db.insert(categoryGroups).values({ slug: 'off-g', name: 'G' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'off-c', name: 'C' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'off-p',
        title: '抵扣测试商品',
        basePrice: 100,
        stockMode: 'manual_stock',
        manualStock: 50,
      })
      .returning();

    // 构造原分润订单 ORD-1（L1 曾得 20，目前余额仅 8）
    await db.insert(orders).values({
      orderNo: 'D1-OFF-ORD-1',
      userId: buyerId,
      agentId: a1.id,
      contactEmail: 'd1-off-buyer@example.test',
      productId: prod.id,
      productTitle: '抵扣测试商品',
      unitPrice: 100,
      totalAmount: 100,
      commissionAmount: 20,
      paymentMethod: 'balance',
      status: 'delivered',
    });
    await db.insert(commissionLedger).values({
      orderNo: 'D1-OFF-ORD-1',
      beneficiaryAgentId: a1.id,
      sourceAgentId: a1.id,
      hopDistance: 0,
      rewardType: 'direct_sale',
      amount: 20,
      note: '原单分润',
    });

    const refRes = await request('/api/admin/orders/D1-OFF-ORD-1/refund', { restock: false }, administrator);
    expect(refRes.status).toBe(200);
    const [recBefore] = await db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, 'D1-OFF-ORD-1'));
    expect(recBefore).toMatchObject({ recoveredAmount: 8, receivableAmount: 12 });

    // 并发两笔 L2 B2B 批采（各产生 L1 极差 10 元），按序自动核销 10 + 2 = 12，L1 实收 8 元
    const b2bOrder = (key: string) =>
      getRuntime().worker.fetch('/api/v1/reseller/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': l2Key },
        body: JSON.stringify({ product_id: prod.id, quantity: 1, idempotency_key: key }),
      });
    const [r1, r2] = await Promise.all([b2bOrder('off-race-1'), b2bOrder('off-race-2')]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const [recAfter] = await db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, 'D1-OFF-ORD-1'));
    expect(recAfter).toMatchObject({ recoveredAmount: 20, receivableAmount: 0 });
    const l1Wallet = await wallet(l1UserId);
    expect(l1Wallet.balance).toBe(8);
    expect(
      l1Wallet.ledger.filter((tx) => tx.type === 'commission_clawback').reduce((s, tx) => s + tx.amount, 0)
    ).toBe(-12);

    const recon = await request('/api/admin/finance/reconciliation?days=30', undefined, administrator);
    expect(recon.status).toBe(200);
    const reconBody = (await recon.json()) as {
      integrity_checks: Array<{ key: string; passed: boolean }>;
    };
    expect(reconBody.integrity_checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('D1-RECEIVABLE-WITHDRAWAL-OFFSET 申请提现优先核销欠款且驳回后欠款状态不回退', async () => {
    const administrator = await adminToken();
    const db = getDb();
    const regL1 = await request('/api/auth/register', {
      email: 'd1-wd-l1@example.test',
      password: 'LocalD1Password123!',
    });
    const regBody = (await regL1.json()) as { token: string; user: { id: number } };
    const l1Token = regBody.token;
    const l1UserId = regBody.user.id;

    await db.update(users).set({ role: 'agent', balance: 100 }).where(eq(users.id, l1UserId));
    await db.insert(walletTransactions).values({
      userId: l1UserId,
      type: 'recharge',
      amount: 100,
      balanceAfter: 100,
      refNo: 'INIT-WD-L1',
      note: '初始',
    });
    const [t1] = await db
      .insert(agentTiers)
      .values({ code: 'd1_wd_t1', name: 'L1', discountRate: 0.7 })
      .returning();
    const [a1] = await db
      .insert(agents)
      .values({
        userId: l1UserId,
        tierId: t1.id,
        slug: 'd1-wd-l1',
        brandName: 'WD-L1',
        apiKey: 'ak-d1-wd-l1',
        status: 'active',
      })
      .returning();

    await db.insert(refundCommissionRecoveries).values({
      orderNo: 'D1-WD-REF-1',
      beneficiaryAgentId: a1.id,
      userId: l1UserId,
      assessedAmount: 20,
      recoveredAmount: 8,
      receivableAmount: 12,
    });
    await db.insert(commissionLedger).values([
      {
        orderNo: 'D1-WD-REF-1',
        beneficiaryAgentId: a1.id,
        sourceAgentId: a1.id,
        rewardType: 'direct_sale',
        amount: 20,
      },
      {
        orderNo: 'D1-WD-REF-1',
        beneficiaryAgentId: a1.id,
        sourceAgentId: a1.id,
        rewardType: 'refund_reversal',
        amount: -8,
      },
    ]);

    // 1) 余额 100、欠款 12，申请提现 95 (> 88) 被拒
    const failWd = await request(
      'http://d1-wd-l1.localhost/api/agent/withdrawals',
      { amount: 95, channel: 'alipay', account_info: 'wd@alipay.com' },
      l1Token
    );
    expect(failWd.status).toBe(400);
    expect(JSON.stringify(await failWd.json())).toContain('88.00');

    // 2) 申请提现 50 -> 核销欠款 12 + 冻结 50，剩余 38
    const okWd = await request(
      'http://d1-wd-l1.localhost/api/agent/withdrawals',
      { amount: 50, channel: 'alipay', account_info: 'wd@alipay.com' },
      l1Token
    );
    const okWdBody = (await okWd.json()) as { id: number; balance: number; offset_amount: number };
    expect(okWd.status, JSON.stringify(okWdBody)).toBe(201);
    expect(okWdBody.balance).toBe(38);
    expect(okWdBody.offset_amount).toBe(12);

    const [recCleared] = await db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, 'D1-WD-REF-1'));
    expect(recCleared).toMatchObject({ recoveredAmount: 20, receivableAmount: 0 });

    // 3) 驳回提现仅退回冻结的 50 至 88，欠款已结清不回退
    const rejectRes = await getRuntime().worker.fetch(`/api/admin/withdrawals/${okWdBody.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${administrator}` },
      body: JSON.stringify({ action: 'rejected', admin_note: '测试驳回' }),
    });
    expect(rejectRes.status).toBe(200);
    expect((await wallet(l1UserId)).balance).toBe(88);
    const [recStillCleared] = await db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, 'D1-WD-REF-1'));
    expect(recStillCleared.receivableAmount).toBe(0);
  });
});
