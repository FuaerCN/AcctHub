import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mailOutbox, outboundWebhooks, paymentIntents, paymentPlugins } from '../../worker/db/schema/index';
import { recoverExpiredBalanceOrders } from '../../worker/domains/orders/orders.balance-recovery.service';
import { runScheduledPaymentMaintenance } from '../../worker/domains/payment/payment.status.service';
import {
  computeWebhookHmacHex,
  createAdminWebhook,
  dispatchBusinessWebhookEvent,
} from '../../worker/domains/webhooks/webhooks.service';
import { drainMailOutbox, enqueueMail } from '../../worker/infra/mail.outbox';
import { claimDueMailRepo, finishMailOutboxRepo } from '../../worker/infra/mail.outbox.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 10：Cron 定时对账恢复、发信箱租约锁与出/入站 Webhook 幂等防线', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('发信箱在站点未启用发信（skipped=true）时立即终结为 disabled 并清空密文，不陷入 12 次重试风暴', async () => {
    await enqueueMail(ctx.env, 0, 'wave10-disabled-test', {
      to: 'buyer@example.com',
      subject: 'Test Subject',
      html: '<p>Secret Payload</p>',
      text: 'Secret Payload',
      scene: 'order_delivery',
    });

    await drainMailOutbox(ctx.env);

    const [row] = await ctx.db
      .select()
      .from(mailOutbox)
      .where(eq(mailOutbox.eventKey, 'wave10-disabled-test'))
      .limit(1);
    expect(row).toBeDefined();
    expect(row?.status).toBe('disabled');
    expect(row?.attempts).toBe(1);
    expect(row?.payload).toBe('');
    expect(row?.leaseUntil).toBe(0);
  });

  it('发信箱原子租约 CAS 申领防止并发双发，且过期或伪造 leaseToken 无法覆写状态', async () => {
    await enqueueMail(ctx.env, 0, 'wave10-lease-cas', {
      to: 'buyer@example.com',
      subject: 'Lease CAS',
      html: '<p>Body</p>',
      text: 'Body',
      scene: 'test',
    });

    const now = Date.now();
    const [first, second] = await Promise.all([
      claimDueMailRepo(ctx.db, now, now + 60_000, 5),
      claimDueMailRepo(ctx.db, now, now + 60_000, 5),
    ]);
    const claimed = [...first, ...second];
    expect(claimed).toHaveLength(1);
    const activeRow = claimed[0];
    if (!activeRow) throw new Error('expected claimed row');

    // 使用错误的 leaseToken 尝试完结应被静默忽略，状态仍为 pending
    await finishMailOutboxRepo(ctx.db, { ...activeRow, leaseToken: 'forged-lease-token' }, 'sent', '', 0);
    const [afterForged] = await ctx.db
      .select()
      .from(mailOutbox)
      .where(eq(mailOutbox.id, activeRow.id))
      .limit(1);
    expect(afterForged?.status).toBe('pending');
    expect(afterForged?.leaseUntil).toBeGreaterThan(0);

    // 持有正确 leaseToken 才能原子推进为 sent
    await finishMailOutboxRepo(ctx.db, activeRow, 'sent', '', 0);
    const [afterValid] = await ctx.db
      .select()
      .from(mailOutbox)
      .where(eq(mailOutbox.id, activeRow.id))
      .limit(1);
    expect(afterValid?.status).toBe('sent');
    expect(afterValid?.payload).toBe('');
  });

  it('出站 Webhook 必带 X-AcctHub-Delivery-Id，拒绝超长 delivered_payload，并流式截断超大响应体防 OOM', async () => {
    const created = await createAdminWebhook(ctx.env, {
      name: 'Wave10 Hook',
      url: 'https://hooks.example.com/deliver',
      secret: 'whsec_wave10_super_secret_key_123456',
      events: ['order.delivered'],
      enabled: true,
      allow_fulfill_override: true,
    });

    const capturedHeaders: Array<{ deliveryId: string | null; sig: string | null; ts: string | null }> = [];
    const oversizedPayload = 'K'.repeat(20_005);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const h = new Headers(init?.headers);
      capturedHeaders.push({
        deliveryId: h.get('X-AcctHub-Delivery-Id'),
        sig: h.get('X-AcctHub-Signature'),
        ts: h.get('X-AcctHub-Timestamp'),
      });
      return new Response(JSON.stringify({ delivered_payload: oversizedPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const res = await dispatchBusinessWebhookEvent(ctx.env, 'order.delivered', {
      order_no: 'AH-WAVE10-CAP-001',
    });

    expect(capturedHeaders).toHaveLength(1);
    expect(capturedHeaders[0]?.deliveryId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(capturedHeaders[0]?.sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(res.deliveredPayloadOverride).toBeUndefined();

    const [hookRow] = await ctx.db
      .select()
      .from(outboundWebhooks)
      .where(eq(outboundWebhooks.id, created.webhook.id))
      .limit(1);
    expect(hookRow?.lastError).toContain('20000');

    // 验证超大流式响应体 (> 128KB) 被安全截断而不抛异常
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const chunk = new Uint8Array(16 * 1024).fill(65);
      let count = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (count >= 12) {
            controller.close();
            return;
          }
          count += 1;
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 502 });
    });

    const bigRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.delivered', {
      order_no: 'AH-WAVE10-CAP-002',
    });
    expect(bigRes.deliveredPayloadOverride).toBeUndefined();
    const [afterBig] = await ctx.db
      .select()
      .from(outboundWebhooks)
      .where(eq(outboundWebhooks.id, created.webhook.id))
      .limit(1);
    expect(afterBig?.lastStatus).toBe(502);
    expect(afterBig?.lastError.length).toBeLessThanOrEqual(180);
  });

  it('入站 /api/webhooks/fulfill-callback 拒绝超长请求体、非整数时间戳走私与非法 hex 签名', async () => {
    const secret = 'whsec_wave10_inbound_secret_987654';
    await createAdminWebhook(ctx.env, {
      name: 'Inbound Guard Hook',
      url: 'https://hooks.example.com/inbound',
      secret,
      events: ['order.created'],
      enabled: true,
      allow_fulfill_override: true,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ order_no: 'AH-WAVE10-IN-001', delivered_payload: 'CODE-1234' });

    // 1. 拒绝非严格整数时间戳（小数/加号走私）
    const decimalTs = `${nowSec}.5`;
    const decimalSig = await computeWebhookHmacHex(secret, decimalTs, body);
    const decimalRes = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': decimalTs,
        'X-AcctHub-Signature': `sha256=${decimalSig}`,
      },
      body,
    });
    expect(decimalRes.status).toBe(401);

    // 2. 拒绝非法格式签名（非 64 位 hex，快速失败）
    const badHexRes = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': String(nowSec),
        'X-AcctHub-Signature': 'sha256=not-a-valid-hex-signature',
      },
      body,
    });
    expect(badHexRes.status).toBe(401);

    // 3. 拒绝超过 64KB 的超大请求体
    const hugeBody = JSON.stringify({
      order_no: 'AH-WAVE10-IN-001',
      delivered_payload: 'X'.repeat(70_000),
    });
    const hugeRes = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': String(nowSec),
        'X-AcctHub-Signature': `sha256=${'a'.repeat(64)}`,
      },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(400);
  });

  it('Cron 支付维护在单个 USDT 分桶异常时隔离故障，仍继续清理过期支付单且余额恢复返回准确计数', async () => {
    // 启用主站 USDT-TRC20 通道但令链上 fetch 抛出故障
    await ctx.db
      .insert(paymentPlugins)
      .values({
        id: 'usdt_trc20',
        name: 'USDT TRC20',
        description: 'Wave 10 test plugin',
        enabled: 1,
        configJson: JSON.stringify({
          wallet_address: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
          api_base: 'https://api.trongrid.io',
        }),
      })
      .onConflictDoNothing();

    const futureIso = new Date(Date.now() + 600_000).toISOString().replace('T', ' ').slice(0, 19);
    const pastIso = new Date(Date.now() - 600_000).toISOString().replace('T', ' ').slice(0, 19);

    await ctx.db.insert(paymentIntents).values([
      {
        intentNo: 'PI-WAVE10-USDT-1',
        bizType: 'order',
        bizRef: 'AH-WAVE10-USDT-1',
        siteAgentId: 0,
        paymentOwnerAgentId: 0,
        provider: 'usdt_trc20',
        amountCny: 10,
        payAmount: 1.4,
        currency: 'USDT',
        status: 'pending',
        fulfillStatus: 'pending',
        expiresAt: futureIso,
      },
      {
        intentNo: 'PI-WAVE10-EXP-1',
        bizType: 'order',
        bizRef: 'AH-WAVE10-EXP-1',
        siteAgentId: 0,
        paymentOwnerAgentId: 0,
        provider: 'stripe',
        amountCny: 19.9,
        payAmount: 19.9,
        currency: 'CNY',
        status: 'pending',
        fulfillStatus: 'pending',
        expiresAt: pastIso,
      },
    ]);

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Simulated TronGrid timeout'));

    const summary = await runScheduledPaymentMaintenance(ctx.env);
    expect(summary.expiredIntents).toBeGreaterThanOrEqual(1);

    const [expiredRow] = await ctx.db
      .select({ status: paymentIntents.status })
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, 'PI-WAVE10-EXP-1'))
      .limit(1);
    expect(expiredRow?.status).toBe('expired');

    const recoveredCount = await recoverExpiredBalanceOrders(ctx.env);
    expect(recoveredCount).toBe(0);
  });
});
