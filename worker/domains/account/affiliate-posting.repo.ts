import { isTrackableClientIp, normalizeCanonicalEmailIdentity } from '@shared/domain/email-identity';
import { roundCurrency } from '@shared/domain/money';
import { and, asc, eq, exists, inArray, notExists, or, sql } from 'drizzle-orm';
import {
  affiliateLedgers,
  agents,
  commissionLedger,
  orders,
  products,
  users,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { getAgentLineageNodeRepo } from '../agent/settlement.repo';
import { hasReferrerRecentIpOverlapRepo, loadAffiliateConfigRepo } from './affiliate.repo';
import { accountCanPost, commitWalletEvent, promoPosting, walletEventKey } from './wallet-event.repo';

export async function listUnsettledAffiliateOrders(db: AppDatabase) {
  return db
    .select({ reward: affiliateLedgers })
    .from(affiliateLedgers)
    .innerJoin(orders, eq(orders.orderNo, affiliateLedgers.orderNo))
    .innerJoin(users, eq(users.id, affiliateLedgers.referrerUserId))
    .where(
      and(
        eq(affiliateLedgers.status, 'pending'),
        inArray(orders.status, ['paid', 'delivered']),
        or(eq(users.status, 'active'), eq(users.status, ''))
      )
    )
    .orderBy(asc(affiliateLedgers.id))
    .limit(30);
}

export function findAffiliateReward(db: AppDatabase, orderNo: string) {
  return db.select().from(affiliateLedgers).where(eq(affiliateLedgers.orderNo, orderNo)).get();
}

/** 计算代理分站零售订单的站长实际毛利上限（防止分站 0 加价配置高比例返佣套空平台备付金） */
async function resolveSubSiteAffiliateMarginCap(
  db: AppDatabase,
  orderMeta: {
    orderNo: string;
    agentId: number;
    productId: number;
    specId: string;
    quantity: number;
    totalAmount: number;
  }
): Promise<number> {
  const directSaleRow = await db
    .select({ amount: commissionLedger.amount })
    .from(commissionLedger)
    .where(
      and(
        eq(commissionLedger.orderNo, orderMeta.orderNo),
        eq(commissionLedger.beneficiaryAgentId, orderMeta.agentId),
        eq(commissionLedger.rewardType, 'direct_sale')
      )
    )
    .get();
  if (directSaleRow) {
    return Math.max(0, roundCurrency(Number(directSaleRow.amount || 0)));
  }

  const [sellerNode, prodRow] = await Promise.all([
    getAgentLineageNodeRepo(db, orderMeta.agentId),
    db
      .select({ basePrice: products.basePrice, specsJson: products.specsJson })
      .from(products)
      .where(eq(products.id, orderMeta.productId))
      .get(),
  ]);
  if (sellerNode?.status !== 'active' || !prodRow) return 0;
  const specs = safeJsonParse<Array<{ id: string; price: number }>>(prodRow.specsJson || '[]', []);
  const matchedSpec = specs.find((s) => s.id === (orderMeta.specId || 'default')) ?? specs[0];
  const mainUnit = Number(matchedSpec?.price ?? prodRow.basePrice ?? 0);
  const qty = Math.max(1, Number(orderMeta.quantity || 1));
  const floorCost = roundCurrency(mainUnit * qty * Number(sellerNode.discount_rate));
  return Math.max(0, roundCurrency(orderMeta.totalAmount - floorCost));
}

/**
 * 生成与订单完成写入一并提交的待发返佣记录，金额和比例此后固定：
 * - 强制仅限 platform_collect 平台代收 Web 零售单，封堵 tenant_direct_collect 无备付金铸币漏洞；
 * - 分站订单返佣额同时受分站本单零售利润硬封顶；
 * - 实时拦截拉黑推荐人、买家关联代理账号、同收货邮箱主体（+tag/点号别名）及同真实客户端 IP 马甲自买刷佣。
 */
export async function prepareAffiliateRewardAfterOrderFinalization(
  db: AppDatabase,
  orderNo: string,
  status: string | undefined
) {
  if (status !== 'paid' && status !== 'delivered') return [];
  const orderMeta = await db
    .select({
      agentId: orders.agentId,
      userId: orders.userId,
      contactEmail: orders.contactEmail,
      buyerIp: orders.buyerIp,
      settlementMode: orders.settlementMode,
      productOwnerAgentId: orders.productOwnerAgentId,
      channel: orders.channel,
      totalAmount: orders.totalAmount,
      productId: orders.productId,
      specId: orders.specId,
      quantity: orders.quantity,
    })
    .from(orders)
    .where(eq(orders.orderNo, orderNo))
    .get();
  if (!orderMeta?.userId) return [];
  if (
    orderMeta.productOwnerAgentId !== 0 ||
    orderMeta.channel !== 'web' ||
    orderMeta.settlementMode !== 'platform_collect'
  ) {
    return [];
  }

  const siteId = Number(orderMeta.agentId ?? 0);
  const config = await loadAffiliateConfigRepo(db, siteId);
  if (!config.enabled || config.commissionRate <= 0) return [];

  const buyer = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      siteAgentId: users.siteAgentId,
      referredByUserId: users.referredByUserId,
    })
    .from(users)
    .where(eq(users.id, orderMeta.userId))
    .get();
  if (!buyer?.referredByUserId || buyer.role !== 'user' || Number(buyer.siteAgentId ?? 0) !== siteId) {
    return [];
  }
  if (buyer.id === buyer.referredByUserId) return [];

  const [referrer, buyerAgentRow] = await Promise.all([
    db
      .select({
        id: users.id,
        email: users.email,
        status: users.status,
        siteAgentId: users.siteAgentId,
      })
      .from(users)
      .where(eq(users.id, buyer.referredByUserId))
      .get(),
    db.select({ id: agents.id }).from(agents).where(eq(agents.userId, buyer.id)).get(),
  ]);
  if (!referrer || buyerAgentRow) return [];
  if (referrer.status && referrer.status !== 'active') return [];

  const blacklistedReferrer = await db
    .select({ id: users.id })
    .from(users)
    .where(and(sql`lower(${users.email}) = ${referrer.email.toLowerCase()}`, eq(users.status, 'blacklisted')))
    .get();
  if (blacklistedReferrer) return [];

  // 反马甲自买硬校验 1：买家注册邮箱或本单收卡邮箱与推荐人邮箱属同一归一化主体（含 +tag 子地址与 Gmail 点号别名）
  const refCanon = normalizeCanonicalEmailIdentity(referrer.email);
  if (
    refCanon &&
    (refCanon === normalizeCanonicalEmailIdentity(buyer.email) ||
      refCanon === normalizeCanonicalEmailIdentity(orderMeta.contactEmail))
  ) {
    return [];
  }

  // 反马甲自买硬校验 2：下单真实客户端 IP 与推荐人近 7 天登录/下单 IP 重合
  if (
    isTrackableClientIp(orderMeta.buyerIp) &&
    (await hasReferrerRecentIpOverlapRepo(db, referrer.id, orderMeta.buyerIp))
  ) {
    return [];
  }

  let effectiveMaxReward = config.maxReward > 0 ? config.maxReward : Number.POSITIVE_INFINITY;
  if (siteId > 0) {
    const marginCap = await resolveSubSiteAffiliateMarginCap(db, {
      orderNo,
      agentId: siteId,
      productId: orderMeta.productId,
      specId: orderMeta.specId,
      quantity: orderMeta.quantity,
      totalAmount: orderMeta.totalAmount,
    });
    if (marginCap < 0.01) return [];
    effectiveMaxReward = Math.min(effectiveMaxReward, marginCap);
  }

  const paid = sql`round(${orders.totalAmount}, 2)`;
  const rawReward = sql`round(${paid} * ${config.commissionRate}, 2)`;
  const reward = Number.isFinite(effectiveMaxReward)
    ? sql`round(min(${rawReward}, ${roundCurrency(effectiveMaxReward)}), 2)`
    : rawReward;
  const referrerScope =
    siteId > 0
      ? sql`(referrer.site_agent_id = ${siteId} or exists (select 1 from ${agents} where ${agents.id} = ${siteId} and ${agents.userId} = referrer.id and ${agents.status} = 'active'))`
      : sql`referrer.site_agent_id = 0`;

  return [
    db
      .insert(affiliateLedgers)
      .select(sql`
      select null, referrer.id, buyer.id, ${orders.orderNo}, ${paid}, ${config.commissionRate}, ${reward},
        0, 'pending', datetime('now')
      from ${orders}
      join ${users} buyer on buyer.id = ${orders.userId}
      join ${users} referrer on referrer.id = buyer.referred_by_user_id
      where ${orders.orderNo} = ${orderNo} and ${orders.status} = ${status}
        and ${orders.productOwnerAgentId} = 0
        and ${orders.settlementMode} = 'platform_collect'
        and ${orders.channel} = 'web' and coalesce(${orders.agentId}, 0) = ${siteId}
        and buyer.site_agent_id = ${siteId} and ${referrerScope}
        and buyer.role = 'user' and buyer.id <> referrer.id
        and (referrer.status = 'active' or referrer.status = '')
        and not exists (select 1 from ${agents} a_b where a_b.user_id = buyer.id)
        and ${paid} + 0.001 >= ${config.minOrderAmount} and ${reward} >= 0.01
    `)
      .onConflictDoNothing({ target: affiliateLedgers.orderNo }),
  ];
}

type AffiliateReward = Pick<
  typeof affiliateLedgers.$inferSelect,
  'referrerUserId' | 'buyerUserId' | 'orderNo' | 'orderAmount' | 'commissionRate' | 'rewardAmount'
>;

export async function reserveOrderPromoAtomically(
  db: AppDatabase,
  input: { userId: number; maxAmount: number; orderNo: string; note: string },
  options?: { payableAmount?: number }
) {
  const payableAmount = options?.payableAmount ?? input.maxAmount;
  const available = db
    .select({ amount: sql<number>`max(0, min(${input.maxAmount}, round(${users.promoBalance}, 2)))` })
    .from(users)
    .where(eq(users.id, input.userId));
  const amount = sql<number>`(${available})`;
  const reserveOrder = and(
    eq(orders.orderNo, input.orderNo),
    eq(orders.userId, input.userId),
    eq(orders.status, 'processing')
  );
  const ref = walletEventKey('promo-spend', input.orderNo, input.userId);
  const event = await commitWalletEvent(
    db,
    {
      eventKey: ref,
      amount,
      when: and(
        sql`${amount} >= 0.01`,
        exists(db.select({ id: orders.id }).from(orders).where(reserveOrder))
      ),
    },
    (owned) => {
      const postedAmount = db
        .select({ amount: walletEvents.amount })
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, ref));
      return [
        ...promoPosting(db, owned, {
          ...input,
          amount: sql`-(${postedAmount})`,
          type: 'spend',
          refNo: input.orderNo,
        }),
        db
          .update(orders)
          .set({
            promoUsedAmount: sql`(${postedAmount})`,
            totalAmount: sql`round(${payableAmount} - (${postedAmount}), 2)`,
          })
          .where(and(reserveOrder, owned)),
      ];
    }
  );
  return event.amount ?? 0;
}

export async function postAffiliateRewardAtomically(db: AppDatabase, input: AffiliateReward) {
  const eligibleOrder = exists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.orderNo, input.orderNo),
          eq(orders.settlementMode, 'platform_collect'),
          inArray(orders.status, ['paid', 'delivered'])
        )
      )
  );
  const activeReferrer = exists(
    db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, input.referrerUserId),
          or(eq(users.status, 'active'), eq(users.status, '')),
          notExists(
            db
              .select({ id: sql<number>`1` })
              .from(sql`users u_blk`)
              .where(sql`lower(u_blk.email) = lower(${users.email}) and u_blk.status = 'blacklisted'`)
          )
        )
      )
  );
  const pending = and(
    eq(affiliateLedgers.orderNo, input.orderNo),
    eq(affiliateLedgers.status, 'pending'),
    eq(affiliateLedgers.referrerUserId, input.referrerUserId),
    eq(affiliateLedgers.rewardAmount, input.rewardAmount)
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('affiliate-reward', input.orderNo),
      amount: input.rewardAmount,
      when: and(
        eligibleOrder,
        activeReferrer,
        accountCanPost(db, input.referrerUserId, input.rewardAmount, true),
        exists(db.select({ id: affiliateLedgers.id }).from(affiliateLedgers).where(pending))
      ),
    },
    (owned) => [
      ...promoPosting(db, owned, {
        userId: input.referrerUserId,
        type: 'reward',
        amount: input.rewardAmount,
        refNo: input.orderNo,
        note: `受邀好友消费实付 ¥${input.orderAmount.toFixed(2)} 推广返佣 (${(input.commissionRate * 100).toFixed(1)}%)`,
      }),
      db.update(affiliateLedgers).set({ status: 'settled' }).where(and(pending, owned)),
    ]
  );
  return event.applied;
}
