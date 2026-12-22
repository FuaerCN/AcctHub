import { roundCurrency, subMoney } from '@shared/domain/money';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import {
  affiliateLedgers,
  agents,
  commissionLedger,
  type OrderRow,
  promoTransactions,
  users,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { readWalletEvent, walletEventKey } from '../account/wallet-event.repo';

export interface CommissionRecoveryPlanItem {
  beneficiaryAgentId: number;
  userId: number;
  assessed: number;
  recovered: number;
  receivable: number;
}

export interface AffiliateRefundPlan {
  referrerUserId: number;
  ledgerStatus: 'pending' | 'settled';
  rewardAmount: number;
  clawbackAmt: number;
}

export interface DirectCollectFloorRefundPlan {
  sellerUserId: number;
  floorAmount: number;
  debitKey: string;
  refundKey: string;
}

/** 预读单笔订单退款事务需同步冲正的推广消费金、推广返利追缴（含 pending 冻结取消）、多级代理分润追回及分站直收拿货底价退还计划 */
export async function prepareRefundAccountingPlan(db: AppDatabase, order: OrderRow) {
  const floorDebitKey = walletEventKey('direct-collect-floor', order.orderNo);
  const floorRefundKey = walletEventKey('direct-collect-floor-refund', order.orderNo);
  const checkDirectFloor = Boolean(order.settlementMode === 'tenant_direct_collect' && order.agentId);

  const [
    promoNetRow,
    activeAffiliateRow,
    commRows,
    directSaleRow,
    floorDebitEvt,
    floorRefundEvt,
    sellingAgentRow,
  ] = await Promise.all([
    order.userId
      ? db
          .select({
            net: sql<number>`COALESCE(round(-SUM(${promoTransactions.amount}), 2), 0)`,
          })
          .from(promoTransactions)
          .where(
            and(
              eq(promoTransactions.refNo, order.orderNo),
              eq(promoTransactions.userId, order.userId),
              inArray(promoTransactions.type, ['spend', 'refund'])
            )
          )
          .get()
      : Promise.resolve(undefined),
    db
      .select({
        referrerUserId: affiliateLedgers.referrerUserId,
        rewardAmount: affiliateLedgers.rewardAmount,
        status: affiliateLedgers.status,
        referrerPromoBalance: users.promoBalance,
      })
      .from(affiliateLedgers)
      .leftJoin(users, eq(users.id, affiliateLedgers.referrerUserId))
      .where(
        and(
          eq(affiliateLedgers.orderNo, order.orderNo),
          inArray(affiliateLedgers.status, ['pending', 'settled'])
        )
      )
      .get(),
    db
      .select({
        beneficiaryAgentId: commissionLedger.beneficiaryAgentId,
        userId: agents.userId,
        assessed: sql<number>`round(SUM(${commissionLedger.amount}), 2)`,
        balance: users.balance,
      })
      .from(commissionLedger)
      .innerJoin(agents, eq(agents.id, commissionLedger.beneficiaryAgentId))
      .leftJoin(users, eq(users.id, agents.userId))
      .where(and(eq(commissionLedger.orderNo, order.orderNo), gt(commissionLedger.amount, 0)))
      .groupBy(commissionLedger.beneficiaryAgentId, agents.userId, users.balance),
    order.agentId && order.settlementMode !== 'tenant_direct_collect'
      ? db
          .select({ id: commissionLedger.id })
          .from(commissionLedger)
          .where(
            and(
              eq(commissionLedger.orderNo, order.orderNo),
              eq(commissionLedger.beneficiaryAgentId, order.agentId),
              eq(commissionLedger.rewardType, 'direct_sale')
            )
          )
          .limit(1)
          .get()
      : Promise.resolve(undefined),
    checkDirectFloor ? readWalletEvent(db, floorDebitKey) : Promise.resolve(undefined),
    checkDirectFloor ? readWalletEvent(db, floorRefundKey) : Promise.resolve(undefined),
    checkDirectFloor && order.agentId
      ? db.select({ userId: agents.userId }).from(agents).where(eq(agents.id, order.agentId)).get()
      : Promise.resolve(undefined),
  ]);

  const promoRefundAmt =
    order.userId && Number(promoNetRow?.net || 0) > 0 ? roundCurrency(Number(promoNetRow?.net || 0)) : 0;

  const affiliatePlan: AffiliateRefundPlan | null = activeAffiliateRow
    ? {
        referrerUserId: activeAffiliateRow.referrerUserId,
        ledgerStatus: activeAffiliateRow.status === 'pending' ? 'pending' : 'settled',
        rewardAmount: roundCurrency(Number(activeAffiliateRow.rewardAmount || 0)),
        clawbackAmt:
          activeAffiliateRow.status === 'settled'
            ? roundCurrency(
                Math.min(
                  activeAffiliateRow.rewardAmount,
                  Math.max(0, Number(activeAffiliateRow.referrerPromoBalance ?? 0))
                )
              )
            : 0,
      }
    : null;

  const recoveries: CommissionRecoveryPlanItem[] = commRows
    .map((row) => {
      const assessed = roundCurrency(Number(row.assessed || 0));
      const recovered = roundCurrency(Math.min(assessed, Math.max(0, Number(row.balance ?? 0))));
      const receivable = roundCurrency(Math.max(0, subMoney(assessed, recovered)));
      return {
        beneficiaryAgentId: row.beneficiaryAgentId,
        userId: row.userId,
        assessed,
        recovered,
        receivable,
      };
    })
    .filter((r) => r.assessed >= 0.01);

  const rawFloorAmt = roundCurrency(Number(floorDebitEvt?.amount ?? 0));
  const directCollectFloorPlan: DirectCollectFloorRefundPlan | null =
    checkDirectFloor && rawFloorAmt >= 0.01 && !floorRefundEvt && sellingAgentRow?.userId
      ? {
          sellerUserId: sellingAgentRow.userId,
          floorAmount: rawFloorAmt,
          debitKey: floorDebitKey,
          refundKey: floorRefundKey,
        }
      : null;

  return {
    promoRefundAmt,
    affiliatePlan,
    recoveries,
    directCollectFloorPlan,
    shouldReverseSellerRevenue: Boolean(directSaleRow),
  };
}
