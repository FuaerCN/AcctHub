import { parseUtcDateTimeMs } from '@shared/domain/commerce-modes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestD1Database } from '../../../tests/integration/helpers/test-d1';
import { categories, categoryGroups, groupBuySessions, orders, products, users } from '../../db/schema/index';
import { hashPassword } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { joinGroupBuySessionAtomicRepo } from './group-buy.repo';
import { validateGroupBuyCheckout } from './group-buy.service';

describe('group-buy.service UTC 时区解析与 SQLite datetime() 语义一致性测试', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    vi.useRealTimers();
    cleanup?.();
    cleanup = undefined;
  });

  it('parseUtcDateTimeMs 将 SQLite YYYY-MM-DD HH:MM:SS 按 UTC 解析且与 ISO-Z 一致', () => {
    const spaceUtc = '2026-11-30 20:09:41';
    const isoUtc = '2026-11-30T20:09:41.000Z';

    expect(parseUtcDateTimeMs(spaceUtc)).toBe(Date.parse(isoUtc));
    expect(parseUtcDateTimeMs('2026-11-30T20:09:41')).toBe(Date.parse(isoUtc));
    expect(parseUtcDateTimeMs('2026-11-30T20:09:41+08:00')).toBe(Date.parse('2026-11-30T12:09:41.000Z'));
    expect(Number.isNaN(parseUtcDateTimeMs(''))).toBe(true);
    expect(Number.isNaN(parseUtcDateTimeMs(null))).toBe(true);
  });

  it('validateGroupBuyCheckout 对 SQLite 空格时间 expiresAt 的过期判定与 SQLite datetime() 完全一致', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    cleanup = close;
    const db = createDb(d1);

    const [group] = await db
      .insert(categoryGroups)
      .values({ slug: 'grp-tz', name: '时区测试分组', sortOrder: 1 })
      .returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'cat-tz', name: '时区测试分类', sortOrder: 1 })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'gb-tz-prod',
        title: '拼团时区验证商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 20,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 80,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const pwdHash = await hashPassword('TzTest123!');
    const [leader] = await db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'tz-leader@example.test',
        displayName: 'Leader',
        passwordHash: pwdHash,
      })
      .returning();
    const [member] = await db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'tz-member@example.test',
        displayName: 'Member',
        passwordHash: pwdHash,
      })
      .returning();

    const [session] = await db
      .insert(groupBuySessions)
      .values({
        code: 'GBTZ2026',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: leader.id,
        leaderName: 'Leader',
        requiredSize: 3,
        currentSize: 1,
        groupPrice: 80,
        status: 'open',
        // SQLite UTC 空格格式：等价于 2026-11-30T20:09:41.000Z
        expiresAt: '2026-11-30 20:09:41',
      })
      .returning();

    // 1. 在 UTC 19:00:00（即使本地为 UTC+8，也不得按 12:09:41Z 误拒）：validate 与 repo 均放行
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T19:00:00.000Z'));

    const checked = await validateGroupBuyCheckout(db, {
      siteAgentId: 0,
      product: prod,
      specId: 'std',
      qty: 1,
      user: {
        id: member.id,
        email: member.email,
        display_name: member.displayName,
        role: 'user',
        balance: 500,
        total_recharged: 0,
        promo_balance: 0,
        site_agent_id: 0,
      },
      mode: 'join',
      code: 'GBTZ2026',
    });
    expect(checked.groupPrice).toBe(80);

    await db.insert(orders).values({
      orderNo: 'AH-TZ-BEFORE',
      userId: member.id,
      productId: prod.id,
      productTitle: prod.title,
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: member.email,
    });

    const repoBeforeExpiry = await joinGroupBuySessionAtomicRepo(db, {
      sessionId: session.id,
      userId: member.id,
      orderNo: 'AH-TZ-BEFORE',
      email: member.email,
      paidAmount: 80,
      promoUsedAmount: 0,
      nowIso: new Date().toISOString(),
    });
    expect(repoBeforeExpiry.joined).toBe(true);

    // 2. 在 UTC 20:10:00（真实已过期）：validate 抛出过期冲突，repo 同样拒绝加入
    vi.setSystemTime(new Date('2026-11-30T20:10:00.000Z'));
    await expect(
      validateGroupBuyCheckout(db, {
        siteAgentId: 0,
        product: prod,
        specId: 'std',
        qty: 1,
        user: {
          id: member.id + 100,
          email: 'tz-other@example.test',
          display_name: 'Other',
          role: 'user',
          balance: 500,
          total_recharged: 0,
          promo_balance: 0,
          site_agent_id: 0,
        },
        mode: 'join',
        code: 'GBTZ2026',
      })
    ).rejects.toThrow('该拼团已过截止时间');

    const repoAfterExpiry = await joinGroupBuySessionAtomicRepo(db, {
      sessionId: session.id,
      userId: member.id + 100,
      orderNo: 'AH-TZ-AFTER',
      email: 'tz-other@example.test',
      paidAmount: 80,
      promoUsedAmount: 0,
      nowIso: new Date().toISOString(),
    });
    expect(repoAfterExpiry.joined).toBe(false);
  });
});
