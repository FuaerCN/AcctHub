import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  orderRefunds,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { closeMemberTicket } from '../../worker/domains/account/account.tickets.repo';
import { procureAfterSaleReplacementForTicket } from '../../worker/domains/upstream/upstream.replacement.service';
import {
  deliverReplacementPurchase,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement-delivery.service';
import {
  abortLocalReplacementAndReleaseCardsRepo,
  claimLocalReplacementCardAtomicRepo,
} from '../../worker/domains/upstream/upstream.replacement-local.repo';
import type { Env } from '../../worker/env';
import { createDb } from '../../worker/infra/db';
import { createTestD1Database } from './helpers/test-d1';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Wave 71: 工单售后与自动质保换卡并发防线', () => {
  it('已中止的本地兜底换新重复调用 abort 不得误释同订单后续已交付换新卡密', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    try {
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 201,
        categoryId: 1,
        slug: 'vip-card-201',
        title: '自动质保会员卡',
        basePrice: 30,
        stockMode: 'cards',
      });
      await db.insert(orders).values({
        orderNo: 'ORD-W71-LOCAL-1',
        publicOrderNo: 'PUB-W71-LOCAL-1',
        contactEmail: 'buyer71@example.test',
        productId: 201,
        productTitle: '自动质保会员卡',
        specId: 'default',
        specName: '默认',
        quantity: 2,
        unitPrice: 30,
        totalAmount: 60,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'ORIG-71-A',
      });
      await db.insert(productCards).values({
        id: 701,
        ownerAgentId: 0,
        productId: 201,
        specId: 'default',
        cardContent: 'LOCAL-REPL-CARD-701',
        status: 'sold',
        orderNo: 'ORD-W71-LOCAL-1',
      });
      await db.insert(upstreamOrders).values([
        {
          id: 9701,
          localOrderNo: 'ORD-W71-LOCAL-1-RP-1',
          attemptNo: 1,
          idempotencyOutTradeNo: 'ORD-W71-LOCAL-1-RP-1',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 201,
          specId: 'default',
          quantity: 1,
          status: 'failed',
          purpose: 'after_sale_replace',
          replacementOrderNo: 'ORD-W71-LOCAL-1',
          rawResponseJson: JSON.stringify({ local_card_ids: [701] }),
        },
        {
          id: 9702,
          localOrderNo: 'ORD-W71-LOCAL-1-RP-1',
          attemptNo: 2,
          idempotencyOutTradeNo: 'ORD-W71-LOCAL-1-RP-1-A2',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 201,
          specId: 'default',
          quantity: 1,
          status: 'succeeded',
          purpose: 'after_sale_replace',
          replacementOrderNo: 'ORD-W71-LOCAL-1',
          rawResponseJson: JSON.stringify({ local_card_ids: [701] }),
        },
      ]);

      const staleAbort = await abortLocalReplacementAndReleaseCardsRepo(
        db,
        {
          id: 9701,
          replacementOrderNo: 'ORD-W71-LOCAL-1',
          rawResponseJson: JSON.stringify({ local_card_ids: [701] }),
        },
        '延迟重复中止',
        [701]
      );
      expect(staleAbort).toBe(false);

      const [card] = await db.select().from(productCards).where(eq(productCards.id, 701));
      expect(card.status).toBe('sold');
      expect(card.orderNo).toBe('ORD-W71-LOCAL-1');
    } finally {
      close();
    }
  });

  it('本地换新采购单已被超时回收为 failed 后，慢节点不得继续认领新卡密', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    try {
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 202,
        categoryId: 1,
        slug: 'vip-card-202',
        title: '超时防护会员卡',
        basePrice: 20,
        stockMode: 'cards',
      });
      await db.insert(productCards).values({
        id: 702,
        ownerAgentId: 0,
        productId: 202,
        specId: 'default',
        cardContent: 'LOCAL-REPL-CARD-702',
        status: 'available',
      });
      await db.insert(upstreamOrders).values({
        id: 9703,
        localOrderNo: 'ORD-W71-STALE-RP-2',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-W71-STALE-RP-2',
        sourceId: 0,
        sourceName: '本地卡密库兜底',
        productId: 202,
        specId: 'default',
        quantity: 1,
        status: 'failed',
        purpose: 'after_sale_replace',
        replacementOrderNo: 'ORD-W71-STALE',
      });

      const won = await claimLocalReplacementCardAtomicRepo(db, 702, 'ORD-W71-STALE', 9703);
      expect(won).toBe(false);

      const [card] = await db.select().from(productCards).where(eq(productCards.id, 702));
      expect(card.status).toBe('available');
      expect(card.orderNo).toBeNull();
    } finally {
      close();
    }
  });

  it('上游换新下单返回失败但并发回执已交付时，严格遵守 CAS 并返回已交付回执而不重复补采', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    const env = { DB: d1, APP_ENV: 'test', CREDENTIAL_KEY: 'w71-test-key' } as unknown as Env;
    try {
      await db.insert(users).values({
        id: 71,
        email: 'w71-buyer@example.test',
        passwordHash: 'hash',
        displayName: 'W71 Buyer',
      });
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 203,
        categoryId: 1,
        slug: 'up-card-203',
        title: '上游直供卡',
        basePrice: 50,
        stockMode: 'cards',
        warrantyType: 'replace',
        warrantyDays: 30,
      });
      await db.insert(orders).values({
        id: 7101,
        orderNo: 'ORD-W71-RACE',
        publicOrderNo: 'PUB-W71-RACE',
        userId: 71,
        agentId: 0,
        productOwnerAgentId: 0,
        contactEmail: 'w71-buyer@example.test',
        productId: 203,
        productTitle: '上游直供卡',
        specId: 'default',
        specName: '默认',
        quantity: 2,
        unitPrice: 25,
        totalAmount: 50,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'ORIG-RACE-001',
        warrantyType: 'replace',
        warrantyDays: 30,
      });
      await db.insert(supportTickets).values({
        id: 710,
        ticketNo: 'TK-W71-RACE',
        siteAgentId: 0,
        userId: 71,
        contactEmail: 'w71-buyer@example.test',
        orderNo: 'ORD-W71-RACE',
        category: 'after_sale',
        subject: '换卡并发回执测试',
        status: 'open',
      });
      await db.insert(upstreamSources).values({
        id: 71,
        name: 'Webhook竞态上游源',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w71.example.test',
        orderUrl: 'https://supplier-w71.example.test/api/v1/reseller/order',
        status: 'active',
      });
      await db.insert(productUpstreamBindings).values({
        id: 71,
        productId: 203,
        specId: 'default',
        sourceId: 71,
        upstreamItemId: 'ITEM-71',
        upstreamSpecId: 'SPEC-71',
        cachedCost: 10,
        cachedStock: 10,
        fulfillmentMode: 'upstream_only',
        isEnabled: 1,
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const [pendingRow] = await db
          .select()
          .from(upstreamOrders)
          .where(eq(upstreamOrders.replacementTicketId, 710));
        expect(pendingRow).toBeTruthy();
        const delivered = await deliverReplacementPurchase(
          env,
          pendingRow,
          ['UP-WEBHOOK-CARD-710'],
          'UP-NO-W71-001',
          10,
          'https://shop.example.test'
        );
        expect(delivered).toBe('succeeded');
        return new Response(JSON.stringify({ code: 400, error: 'late transport error' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      });

      const receipt = await procureAfterSaleReplacementForTicket(env, {
        ticketId: 710,
        quantity: 1,
        originUrl: 'https://shop.example.test',
      });
      expect(receipt.status).toBe('delivered');
      expect(receipt.cards).toEqual(['UP-WEBHOOK-CARD-710']);

      const allPurchases = await db
        .select()
        .from(upstreamOrders)
        .where(eq(upstreamOrders.replacementOrderNo, 'ORD-W71-RACE'));
      expect(allPurchases).toHaveLength(1);
      expect(allPurchases[0].status).toBe('succeeded');
    } finally {
      close();
    }
  });

  it('无公开查单号的已退款历史订单不得绕过换新邮件拦截，且在途换新阻断会员关单', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const db = createDb(d1);
    const env = { DB: d1, APP_ENV: 'test', CREDENTIAL_KEY: 'w71-test-key' } as unknown as Env;
    try {
      await db.insert(users).values({
        id: 72,
        email: 'w72-buyer@example.test',
        passwordHash: 'hash',
        displayName: 'W72 Buyer',
      });
      await db.insert(categories).values({ id: 1, groupId: 1, slug: 'vip', name: '会员', nameEn: 'VIP' });
      await db.insert(products).values({
        id: 204,
        categoryId: 1,
        slug: 'legacy-204',
        title: '历史无公开单号商品',
        basePrice: 15,
        stockMode: 'cards',
      });
      await db.insert(orders).values({
        orderNo: 'ORD-W71-LEGACY',
        publicOrderNo: '',
        userId: 72,
        agentId: 0,
        contactEmail: 'w72-buyer@example.test',
        productId: 204,
        productTitle: '历史无公开单号商品',
        specId: 'default',
        specName: '默认',
        quantity: 1,
        unitPrice: 15,
        totalAmount: 15,
        paymentMethod: 'balance',
        status: 'delivered',
        deliveredPayload: 'LEGACY-CARD-1',
      });
      await db.insert(orderRefunds).values({
        orderNo: 'ORD-W71-LEGACY',
        operationId: 'REF-W71-1',
        siteAgentId: 0,
        mode: 'manual',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: 'balance',
        currency: 'CNY',
        amount: 15,
        amountCny: 15,
      });
      await db.insert(supportTickets).values([
        {
          id: 711,
          ticketNo: 'TK-W71-LEGACY',
          siteAgentId: 0,
          userId: 72,
          contactEmail: 'w72-buyer@example.test',
          orderNo: 'ORD-W71-LEGACY',
          category: 'after_sale',
          subject: '退款中邮件重发拦截',
          status: 'resolved',
        },
        {
          id: 712,
          ticketNo: 'TK-W71-CLOSE',
          siteAgentId: 0,
          userId: 72,
          contactEmail: 'w72-buyer@example.test',
          orderNo: 'ORD-W71-LEGACY',
          category: 'after_sale',
          subject: '在途换新关单拦截',
          status: 'open',
        },
      ]);
      await db.insert(upstreamOrders).values([
        {
          id: 9711,
          localOrderNo: 'ORD-W71-LEGACY-RP-711',
          attemptNo: 1,
          idempotencyOutTradeNo: 'ORD-W71-LEGACY-RP-711',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 204,
          specId: 'default',
          quantity: 1,
          status: 'succeeded',
          purpose: 'after_sale_replace',
          replacementTicketId: 711,
          replacementOrderNo: 'ORD-W71-LEGACY',
          replacementMailStatus: 'failed',
        },
        {
          id: 9712,
          localOrderNo: 'ORD-W71-LEGACY-RP-712',
          attemptNo: 1,
          idempotencyOutTradeNo: 'ORD-W71-LEGACY-RP-712',
          sourceId: 0,
          sourceName: '本地卡密库兜底',
          productId: 204,
          specId: 'default',
          quantity: 1,
          status: 'pending',
          purpose: 'after_sale_replace',
          replacementTicketId: 712,
          replacementOrderNo: 'ORD-W71-LEGACY',
        },
      ]);

      await expect(sendReplacementMail(env, 711, 'https://shop.example.test', true)).rejects.toThrow(
        '退款记录'
      );

      const blockedClose = await closeMemberTicket(db, 712, 72, 0);
      expect(blockedClose).toBe('in_flight_replacement');

      await db.update(upstreamOrders).set({ status: 'failed' }).where(eq(upstreamOrders.id, 9712));
      const allowedClose = await closeMemberTicket(db, 712, 72, 0);
      expect(allowedClose).toBe('closed');

      const [t712] = await db.select().from(supportTickets).where(eq(supportTickets.id, 712));
      expect(t712.status).toBe('closed');
    } finally {
      close();
    }
  });
});
