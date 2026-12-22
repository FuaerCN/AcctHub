import type { PublicGroupBuySessionDto } from '@shared/contracts/commerce.contract';
import { parseUtcDateTimeMs } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import type { SQL } from 'drizzle-orm';
import type { GroupBuySessionRow, ProductRow } from '../../db/schema/index';
import type { AuthUser } from '../../db/types';
import type { Env, TenantContext } from '../../env';
import { readDeliveryPayload } from '../../infra/credential-storage';
import { generateRandomCode } from '../../infra/crypto';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { findOrderByNo } from '../payment/payment.order.repo';
import { findActiveProductByIdOrSlug } from '../storefront/storefront.repo';
import {
  fulfillCompletedGroupBuySession,
  runScheduledGroupBuyMaintenance,
} from './group-buy.fulfill.service';
import {
  createGroupBuySessionRepo,
  deleteEmptyGroupBuySessionRepo,
  findGroupBuyMemberByOrderNoRepo,
  findGroupBuyMemberByUserRepo,
  findGroupBuySessionByCodeRepo,
  findGroupBuySessionByIdRepo,
  type GroupBuyCouponRollback,
  joinGroupBuySessionAtomicRepo,
  listOpenGroupBuySessionsForProductRepo,
  markGroupBuyCompletedCasRepo,
  markOrderGroupingRepo,
  refundGroupBuyMemberAtomicallyRepo,
} from './group-buy.repo';

export { runScheduledGroupBuyMaintenance };

function maskLeaderName(name: string): string {
  const clean = (name || 'Member').trim();
  if (clean.length <= 1) return `${clean}***`;
  if (clean.length <= 3) return `${clean[0]}***`;
  return `${clean.slice(0, 2)}***${clean.slice(-1)}`;
}

function mapPublicSession(row: GroupBuySessionRow): PublicGroupBuySessionDto {
  return {
    id: row.id,
    code: row.code,
    product_id: row.productId,
    spec_id: row.specId,
    leader_name: maskLeaderName(row.leaderName),
    required_size: row.requiredSize,
    current_size: row.currentSize,
    remaining_slots: Math.max(0, row.requiredSize - row.currentSize),
    group_price: Number(row.groupPrice),
    status: row.status as PublicGroupBuySessionDto['status'],
    expires_at: row.expiresAt,
    created_at: row.createdAt,
  };
}

/** 前台查询指定商品进行中的公开拼团列表（按当前站点租户隔离） */
export async function listProductOpenGroupBuys(
  env: Env,
  tenant: TenantContext,
  idOrSlug: string
): Promise<{ sessions: PublicGroupBuySessionDto[] }> {
  const db = createDb(env.DB);
  const siteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(siteAgentId > 0 && tenant.capabilities?.allow_private_products);
  const prod = await findActiveProductByIdOrSlug(db, idOrSlug, siteAgentId, includePrivate);
  if (!prod || Number(prod.groupBuyEnabled || 0) !== 1) return { sessions: [] };
  const rows = await listOpenGroupBuySessionsForProductRepo(
    db,
    siteAgentId,
    prod.id,
    new Date().toISOString()
  );
  return { sessions: rows.map(mapPublicSession) };
}

/** 按拼团分享码查询单团实时进度 */
export async function getPublicGroupBuyByCode(
  env: Env,
  tenant: TenantContext,
  code: string
): Promise<{ session: PublicGroupBuySessionDto }> {
  const db = createDb(env.DB);
  const siteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const row = await findGroupBuySessionByCodeRepo(db, code);
  if (!row || row.siteAgentId !== siteAgentId || Number(row.currentSize || 0) <= 0) {
    throw Errors.notFound('拼团场次不存在或已失效');
  }
  return { session: mapPublicSession(row) };
}

/** 下单前校验拼团参数并返回拼团单价与目标团信息 */
export async function validateGroupBuyCheckout(
  db: AppDatabase,
  params: {
    siteAgentId: number;
    product: ProductRow;
    specId: string;
    qty: number;
    user: AuthUser | null;
    settlementMode?: 'platform_collect' | 'tenant_direct_collect';
    mode: 'start' | 'join';
    code?: string;
  }
): Promise<{ groupPrice: number; targetSession: GroupBuySessionRow | null }> {
  const { siteAgentId, product, specId, qty, user, mode, code } = params;
  if (product.ownerAgentId > 0 || params.settlementMode === 'tenant_direct_collect') {
    throw Errors.forbidden('分站私有或自有直收通道商品不支持拼团合租（直收资金与平台钱包自动退团隔离）');
  }
  if (!user) {
    throw Errors.unauthorized('参与或发起拼团合租请先登录账号，以便超时未成团时自动全额退回钱包余额');
  }
  if (Number(product.groupBuyEnabled || 0) !== 1) {
    throw Errors.validation('该商品暂未开启拼团合租活动');
  }
  const groupPrice = Number(product.groupBuyPrice || 0);
  if (!Number.isFinite(groupPrice) || groupPrice <= 0) {
    throw Errors.validation('该商品拼团价配置无效');
  }
  if (qty !== 1) {
    throw Errors.validation('拼团合租每单限购 1 份，如需多份请另行参团或单独购买');
  }

  if (mode === 'join') {
    const cleanCode = (code || '').trim().toUpperCase();
    if (!cleanCode) throw Errors.validation('请提供要加入的拼团口令/团号');
    const session = await findGroupBuySessionByCodeRepo(db, cleanCode);
    if (
      !session ||
      session.siteAgentId !== siteAgentId ||
      session.productId !== product.id ||
      Number(session.currentSize || 0) <= 0
    ) {
      throw Errors.notFound('未找到该拼团场次');
    }
    if (session.specId !== specId) {
      throw Errors.validation('所选规格与目标拼团规格不一致');
    }
    if (session.status !== 'open' || session.currentSize >= session.requiredSize) {
      throw Errors.conflict('该拼团已满员或已结束，请选择其他团或新开一团');
    }
    const expiresAtMs = parseUtcDateTimeMs(session.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw Errors.conflict('该拼团已过截止时间，请重新开团');
    }
    const alreadyIn = await findGroupBuyMemberByUserRepo(db, session.id, user.id);
    if (alreadyIn) {
      throw Errors.conflict('您已参与该拼团，请勿重复参团');
    }
    return { groupPrice: Number(session.groupPrice), targetSession: session };
  }

  return { groupPrice: roundCurrency(groupPrice), targetSession: null };
}

/** 拼团单支付完成后：开团或入团；若满员则原子成团并立即为全体团员发卡，若参团冲突则原子全额退还实付、推广金并回滚优惠券 */
export async function commitPaidGroupBuyOrder(
  env: Env,
  db: AppDatabase,
  params: {
    siteAgentId: number;
    product: ProductRow;
    specId: string;
    orderNo: string;
    user: { id: number; displayName: string; email: string };
    contactEmail: string;
    paidAmount: number;
    promoUsedAmount: number;
    mode: 'start' | 'join';
    groupBuyCode?: string;
    originUrl: string;
    couponRollback?: GroupBuyCouponRollback;
    guard?: SQL;
  }
): Promise<
  | {
      refundedOnJoinConflict: false;
      session: PublicGroupBuySessionDto;
      completed: boolean;
      finalOrderStatus: string;
      deliveredPayload: string;
    }
  | {
      refundedOnJoinConflict: true;
      conflictMessage: string;
      session: null;
      completed: false;
      finalOrderStatus: 'refunded';
      deliveredPayload: '';
    }
> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let sessionRow: GroupBuySessionRow;

  const refundJoinConflict = async (note: string, conflictMessage: string, memberId?: number) => {
    await refundGroupBuyMemberAtomicallyRepo(db, {
      orderNo: params.orderNo,
      userId: params.user.id,
      cashAmount: params.paidAmount,
      promoAmount: params.promoUsedAmount,
      memberId,
      couponRollback: params.couponRollback,
      guard: params.guard,
      note,
    });
    return {
      refundedOnJoinConflict: true as const,
      conflictMessage,
      session: null,
      completed: false as const,
      finalOrderStatus: 'refunded' as const,
      deliveredPayload: '' as const,
    };
  };

  // 幂等重入保护：若本订单此前已原子写入 group_buy_members（例如异步回调在落盘订单状态前超时重试），直接恢复原场次流程，严禁误判为重复参团退款
  const priorMemberForOrder = await findGroupBuyMemberByOrderNoRepo(db, params.orderNo);
  const priorSessionForOrder = priorMemberForOrder
    ? await findGroupBuySessionByIdRepo(db, priorMemberForOrder.sessionId)
    : null;

  if (priorSessionForOrder) {
    if (priorSessionForOrder.status === 'expired_refunded') {
      return refundJoinConflict(
        '参团时目标拼团已失效或不匹配，自动全额退回钱包余额与推广金',
        '目标拼团场次不存在或已失效，您的实付款与推广金已自动全额退回站内余额',
        priorMemberForOrder?.id
      );
    }
    sessionRow = priorSessionForOrder;
  } else if (params.mode === 'start') {
    const liveGroupPrice = Number(params.product.groupBuyPrice || 0);
    if (
      Number(params.product.groupBuyEnabled || 0) !== 1 ||
      !Number.isFinite(liveGroupPrice) ||
      liveGroupPrice <= 0
    ) {
      return refundJoinConflict(
        '发起拼团时商品拼团活动已关闭或失效，自动全额退回钱包余额与推广金',
        '该商品暂未开启拼团合租活动，您的实付款与推广金已自动全额退回站内余额'
      );
    }
    const requiredSize = Math.max(2, Math.min(20, Math.floor(Number(params.product.groupBuySize || 2))));
    const hours = Math.max(1, Math.min(168, Math.floor(Number(params.product.groupBuyHours || 24))));
    const expiresAt = new Date(nowMs + hours * 3_600_000).toISOString();
    let createdSession: GroupBuySessionRow | null = null;
    for (let attempt = 0; attempt < 4 && !createdSession; attempt++) {
      const code = generateRandomCode('GB', 8).toUpperCase();
      createdSession = await createGroupBuySessionRepo(db, {
        code,
        siteAgentId: params.siteAgentId,
        productId: params.product.id,
        specId: params.specId,
        leaderUserId: params.user.id,
        leaderName: params.user.displayName || params.user.email,
        requiredSize,
        currentSize: 0,
        groupPrice: roundCurrency(Number(params.product.groupBuyPrice || params.paidAmount)),
        status: 'open',
        expiresAt,
      });
    }
    if (!createdSession) {
      return refundJoinConflict(
        '发起拼团团号分配冲突，自动全额退回钱包余额与推广金',
        '发起拼团失败，您的实付款与推广金已自动全额退回站内余额'
      );
    }
    sessionRow = createdSession;
    const joined = await joinGroupBuySessionAtomicRepo(db, {
      sessionId: sessionRow.id,
      userId: params.user.id,
      orderNo: params.orderNo,
      email: params.contactEmail,
      paidAmount: params.paidAmount,
      promoUsedAmount: params.promoUsedAmount,
      nowIso,
      guard: params.guard,
    });
    if (!joined.joined || !joined.session) {
      await deleteEmptyGroupBuySessionRepo(db, sessionRow.id).catch(() => undefined);
      return refundJoinConflict(
        '发起拼团并发冲突，自动全额退回钱包余额与推广金',
        '发起拼团失败，您的实付款与推广金已自动全额退回站内余额'
      );
    }
    sessionRow = joined.session;
  } else {
    const existing = await findGroupBuySessionByCodeRepo(db, params.groupBuyCode || '');
    if (
      !existing ||
      existing.currentSize <= 0 ||
      existing.siteAgentId !== params.siteAgentId ||
      existing.productId !== params.product.id ||
      existing.specId !== params.specId
    ) {
      return refundJoinConflict(
        '参团时目标拼团已失效或不匹配，自动全额退回钱包余额与推广金',
        '目标拼团场次不存在或已失效，您的实付款与推广金已自动全额退回站内余额'
      );
    }
    const alreadyIn = await findGroupBuyMemberByUserRepo(db, existing.id, params.user.id);
    if (alreadyIn && alreadyIn.orderNo !== params.orderNo) {
      return refundJoinConflict(
        '重复参团自动全额退回钱包余额与推广金',
        '您已参与该拼团，本次重复支付的实付款与推广金已自动全额退回站内余额'
      );
    }
    const joined = await joinGroupBuySessionAtomicRepo(db, {
      sessionId: existing.id,
      userId: params.user.id,
      orderNo: params.orderNo,
      email: params.contactEmail,
      paidAmount: params.paidAmount,
      promoUsedAmount: params.promoUsedAmount,
      nowIso,
      guard: params.guard,
      requireNonEmpty: true,
    });
    if (!joined.joined || !joined.session) {
      return refundJoinConflict(
        '参团时目标拼团已满员/过期或重复提交，自动全额退回钱包余额与推广金',
        '目标拼团刚刚已满员、过期或您已参团，您的实付款与推广金已自动全额退回站内余额'
      );
    }
    sessionRow = joined.session;
  }

  // 先将当前订单推进至 grouping 并绑定 sessionId
  await markOrderGroupingRepo(db, params.orderNo, sessionRow.id);

  let completed = sessionRow.status === 'completed';
  if (sessionRow.currentSize >= sessionRow.requiredSize) {
    const casCompleted = await markGroupBuyCompletedCasRepo(db, sessionRow.id, nowIso);
    if (casCompleted) {
      sessionRow = casCompleted;
      completed = true;
      await fulfillCompletedGroupBuySession(env, db, casCompleted, params.originUrl);
    } else {
      const latestSession =
        sessionRow.status === 'completed' ? sessionRow : await findGroupBuySessionByIdRepo(db, sessionRow.id);
      if (latestSession?.status === 'completed') {
        sessionRow = latestSession;
        completed = true;
        await fulfillCompletedGroupBuySession(env, db, latestSession, params.originUrl);
      }
    }
  }

  const latestOrder = await findOrderByNo(db, params.orderNo);
  let deliveredPayload = '';
  if (latestOrder?.status === 'delivered' && latestOrder.deliveredPayload) {
    deliveredPayload = await readDeliveryPayload(env, latestOrder.orderNo, latestOrder.deliveredPayload);
  }

  return {
    refundedOnJoinConflict: false,
    session: mapPublicSession(sessionRow),
    completed,
    finalOrderStatus: latestOrder?.status || 'grouping',
    deliveredPayload,
  };
}
