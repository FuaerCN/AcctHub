import { resolveOrderWarrantySnapshot } from '@shared/index';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  agents,
  categories,
  orderRefunds,
  orders,
  productCards,
  products,
  supportTickets,
  tenantDomains,
  upstreamOrders,
  users,
} from '../../worker/db/schema/index';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import { sendReplacementMail } from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import { abortLocalReplacementAndReleaseCardsRepo } from '../../worker/domains/upstream/upstream.replacement-local.repo';
import type { Env } from '../../worker/env';
import { encryptSecret } from '../../worker/infra/crypto';
import { createDb } from '../../worker/infra/db';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { createTestD1Database } from './helpers/test-d1';

describe('Wave 63: 工单售后、自动质保换卡与本地兜底并发防线', () => {
  it('abortLocalReplacementAndReleaseCardsRepo 先 CAS 锁定非终态再释放卡密，杜绝已交付换新卡密并发回库双卖', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    try {
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 101,
        categoryId: 1,
        slug: 'vip-card-101',
        title: '高并发会员卡',
        basePrice: 25,
        stockMode: 'cards',
      });
      await db.insert(orders).values({
        orderNo: 'ORD-W63-CAS',
        publicOrderNo: 'PUB-W63-CAS',
        contactEmail: 'buyer@example.test',
        productId: 101,
        productTitle: '高并发会员卡',
        specId: 'default',
        specName: '默认',
        quantity: 2,
        unitPrice: 25,
        totalAmount: 50,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'ORIG-CARD-001',
      });
      await db.insert(productCards).values([
        {
          id: 501,
          ownerAgentId: 0,
          productId: 101,
          specId: 'default',
          cardContent: 'REPL-SUCCEEDED-CARD',
          status: 'sold',
          orderNo: 'ORD-W63-CAS',
        },
        {
          id: 502,
          ownerAgentId: 0,
          productId: 101,
          specId: 'default',
          cardContent: 'REPL-PENDING-CARD',
          status: 'sold',
          orderNo: 'ORD-W63-CAS',
        },
      ]);
      await db.insert(upstreamOrders).values([
        {
          id: 901,
          localOrderNo: 'ORD-W63-CAS-RP-1',
          attemptNo: 1,
          idempotencyOutTradeNo: 'ORD-W63-CAS-RP-1',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 101,
          specId: 'default',
          quantity: 1,
          status: 'succeeded',
          purpose: 'after_sale_replace',
          replacementOrderNo: 'ORD-W63-CAS',
          rawResponseJson: JSON.stringify({ local_card_ids: [501] }),
        },
        {
          id: 902,
          localOrderNo: 'ORD-W63-CAS-RP-2',
          attemptNo: 2,
          idempotencyOutTradeNo: 'ORD-W63-CAS-RP-2-A2',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 101,
          specId: 'default',
          quantity: 1,
          status: 'pending',
          purpose: 'after_sale_replace',
          replacementOrderNo: 'ORD-W63-CAS',
          rawResponseJson: JSON.stringify({ local_card_ids: [502] }),
        },
      ]);

      // 已交付终态记录不可被并发中止回库
      const abortedSucceeded = await abortLocalReplacementAndReleaseCardsRepo(
        db,
        {
          id: 901,
          replacementOrderNo: 'ORD-W63-CAS',
          rawResponseJson: JSON.stringify({ local_card_ids: [501] }),
        },
        '并发超时回滚',
        [501]
      );
      expect(abortedSucceeded).toBe(false);
      const [card501] = await db.select().from(productCards).where(eq(productCards.id, 501));
      expect(card501.status).toBe('sold');
      expect(card501.orderNo).toBe('ORD-W63-CAS');

      // 非终态 pending 记录即使传入陈旧快照 rawResponseJson=''，仍从 RETURNING 合并最新已认领 ID 并精准释放
      const abortedPending = await abortLocalReplacementAndReleaseCardsRepo(
        db,
        { id: 902, replacementOrderNo: 'ORD-W63-CAS', rawResponseJson: '' },
        '并发交付失败回库'
      );
      expect(abortedPending).toBe(true);
      const [card502] = await db.select().from(productCards).where(eq(productCards.id, 502));
      expect(card502.status).toBe('available');
      expect(card502.orderNo).toBeNull();
      const [row902] = await db.select().from(upstreamOrders).where(eq(upstreamOrders.id, 902));
      expect(row902.status).toBe('failed');
      expect(row902.replacementTicketId).toBeNull();
    } finally {
      close();
    }
  });

  it('procureAfterSaleReplacementForTicket 直接自愈超时崩溃的本地兜底换新记录，释放滞留卡密并立即完成新轮换新', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    const env = { DB: d1, APP_ENV: 'test' } as Env;
    try {
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 102,
        categoryId: 1,
        slug: 'monthly-vip-102',
        title: '月卡会员',
        basePrice: 30,
        stockMode: 'cards',
        warrantyType: 'days',
        warrantyDays: 30,
      });
      await db.insert(orders).values({
        orderNo: 'ORD-W63-STALE',
        publicOrderNo: 'PUB-W63-STALE',
        contactEmail: 'stale@example.test',
        productId: 102,
        productTitle: '月卡会员',
        specId: 'default',
        specName: '默认',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 30,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'ORIG-KEY-001',
        warrantyType: 'days',
        warrantyDays: 30,
      });
      await db.insert(supportTickets).values({
        id: 6301,
        ticketNo: 'TK-W63-STALE',
        siteAgentId: 0,
        contactEmail: 'stale@example.test',
        orderNo: 'ORD-W63-STALE',
        category: 'after_sale',
        subject: '账号异常换新',
        status: 'open',
      });
      await db.insert(productCards).values({
        id: 601,
        ownerAgentId: 0,
        productId: 102,
        specId: 'default',
        cardContent: 'RECOVERED-LOCAL-KEY-601',
        status: 'sold',
        orderNo: 'ORD-W63-STALE',
      });
      await db.insert(upstreamOrders).values({
        id: 9601,
        localOrderNo: 'ORD-W63-STALE-RP-6301',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-W63-STALE-RP-6301',
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: 102,
        specId: 'default',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: 6301,
        replacementOrderNo: 'ORD-W63-STALE',
        cardsJson: '[]',
        rawResponseJson: JSON.stringify({ local_card_ids: [601] }),
        updatedAt: sql`datetime('now', '-120 seconds')`,
      });

      const receipt = await procureAfterSaleReplacementForTicket(env, {
        ticketId: 6301,
        quantity: 1,
        originUrl: 'https://main.example.com',
      });

      expect(receipt.status).toBe('delivered');
      expect(receipt.cards).toEqual(['RECOVERED-LOCAL-KEY-601']);

      const [staleRow] = await db.select().from(upstreamOrders).where(eq(upstreamOrders.id, 9601));
      expect(staleRow.status).toBe('failed');
      expect(staleRow.replacementTicketId).toBeNull();

      const [card601] = await db.select().from(productCards).where(eq(productCards.id, 601));
      expect(card601.status).toBe('sold');
      expect(card601.orderNo).toBe('ORD-W63-STALE');
    } finally {
      close();
    }
  });

  it('sendReplacementMail 在生产环境拒绝 .localhost 查单链接并回退分站有效主域名，同时阻断存在活跃退款记录的补发请求', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    const env = {
      DB: d1,
      APP_ENV: 'production',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k1',
        keys: { k1: btoa('0123456789abcdef0123456789abcdef') },
      }),
    } as Env;
    try {
      await db.insert(users).values({
        id: 701,
        email: 'agent-w63@example.com',
        displayName: 'W63 Agent',
        passwordHash: 'hash',
        role: 'agent',
      });
      await db.insert(agents).values({
        id: 71,
        userId: 701,
        slug: 'shop-w63',
        brandName: 'W63 严选分站',
        apiKey: 'ak_w63_test',
        status: 'active',
      });
      await db.insert(tenantDomains).values({
        agentId: 71,
        hostname: 'vip.shop-w63.example',
        status: 'active',
        isPrimary: 1,
        sslStatus: 'active',
      });
      await saveSiteMailConfig(env, 71, {
        enabled: true,
        auto_send_order: true,
        provider: 'resend',
        from_name: 'W63 客服',
        from_email: 'noreply@shop-w63.example',
        api_key: 're_test_key_123',
      });
      await db.insert(orders).values({
        orderNo: 'ORD-W63-MAIL',
        publicOrderNo: 'PUB-W63-MAIL',
        agentId: 71,
        tenantSlug: 'shop-w63',
        contactEmail: 'vipbuyer@example.com',
        productId: 103,
        productTitle: '年费会员',
        specId: 'default',
        specName: '标准版',
        quantity: 1,
        unitPrice: 99,
        totalAmount: 99,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'ORIG-99',
        lookupUrl: 'https://shop-w63.localhost/orders',
      });
      await db.insert(supportTickets).values({
        id: 6302,
        ticketNo: 'TK-W63-MAIL',
        siteAgentId: 71,
        contactEmail: 'vipbuyer@example.com',
        orderNo: 'ORD-W63-MAIL',
        category: 'after_sale',
        subject: '换新重发邮件',
        status: 'resolved',
      });
      const sealedCards = await encryptSecret(env, JSON.stringify(['NEW-KEY-W63']), 'upstream-cards:9602');
      await db.insert(upstreamOrders).values({
        id: 9602,
        localOrderNo: 'ORD-W63-MAIL-RP-6302',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-W63-MAIL-RP-6302',
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: 103,
        specId: 'default',
        quantity: 1,
        status: 'succeeded',
        purpose: 'after_sale_replace',
        replacementTicketId: 6302,
        replacementOrderNo: 'ORD-W63-MAIL',
        replacementMailStatus: 'pending',
        cardsJson: sealedCards,
      });

      let sentBody = '';
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        sentBody = typeof init?.body === 'string' ? init.body : '';
        return Response.json({ id: 'resend-w63-ok' });
      });
      try {
        const res = await sendReplacementMail(env, 6302, 'https://admin.example.com', true);
        expect(res.mailStatus).toBe('sent');
        expect(sentBody).toContain('https://vip.shop-w63.example/orders');
        expect(sentBody).not.toContain('shop-w63.localhost');
      } finally {
        fetchSpy.mockRestore();
      }

      // 注入活跃退款记录后，禁止补发换新邮件
      await db.insert(orderRefunds).values({
        orderNo: 'ORD-W63-MAIL',
        operationId: 'op-w63-rf-1',
        siteAgentId: 71,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: 'balance',
        currency: 'CNY',
        amount: 99,
        amountCny: 99,
      });
      await db
        .update(upstreamOrders)
        .set({ replacementMailStatus: 'failed' })
        .where(eq(upstreamOrders.id, 9602));

      await expect(sendReplacementMail(env, 6302, 'https://admin.example.com', true)).rejects.toThrow(
        '退款记录'
      );
    } finally {
      close();
    }
  });

  it('resolveOrderWarrantySnapshot 阻断跨质保类型单位混算（小时与天数互串）并保持同类型回退一致', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    const createdAt = '2026-12-13 10:00:00';

    const daysMismatch = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'days',
        orderWarrantyDays: 0,
        orderCreatedAt: createdAt,
        prodWarrantyType: 'first_login',
        prodWarrantyDays: 48,
      },
      now
    );
    expect(daysMismatch.warranty_type).toBe('days');
    expect(daysMismatch.warranty_days).toBe(7);

    const firstLoginMismatch = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'first_login',
        orderWarrantyDays: 0,
        orderDeliveredAt: createdAt,
        prodWarrantyType: 'full_period',
        prodWarrantyDays: 30,
      },
      now
    );
    expect(firstLoginMismatch.warranty_type).toBe('first_login');
    expect(firstLoginMismatch.warranty_days).toBe(24);

    const sameType = resolveOrderWarrantySnapshot(
      {
        orderWarrantyType: 'days',
        orderWarrantyDays: 0,
        orderCreatedAt: createdAt,
        prodWarrantyType: 'days',
        prodWarrantyDays: 14,
      },
      now
    );
    expect(sameType.warranty_type).toBe('days');
    expect(sameType.warranty_days).toBe(14);
  });
});
