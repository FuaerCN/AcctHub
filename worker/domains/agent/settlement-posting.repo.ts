import { and, eq, exists, inArray, type SQL, sql } from 'drizzle-orm';
import { agents, commissionLedger, orders } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import {
  accountCanPost,
  commitWalletEvent,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import {
  buildReceivableOffsetSteps,
  buildReceivableOffsetWhenGuards,
  buildReceivableSnapshotSignature,
  hasReceivableSnapshotChanged,
  listOpenCommissionReceivablesByAgentIds,
  type PlannedReceivableOffset,
  planReceivableOffsets,
  RECEIVABLE_OFFSET_MAX_ATTEMPTS,
  type ReceivableSnapshotSignature,
} from '../refund/recovery-offset.repo';

export type CommissionPosting = Omit<typeof commissionLedger.$inferInsert, 'id' | 'createdAt'> & {
  userId: number;
  revenue: number;
  walletNote: string;
  amount: number;
};

export async function listPostedCommissions(db: AppDatabase, orderNo: string) {
  return db
    .select()
    .from(commissionLedger)
    .where(
      and(
        eq(commissionLedger.orderNo, orderNo),
        inArray(commissionLedger.rewardType, [
          'direct_sale',
          'b2b_wholesale_spread',
          'differential_override',
          'tier_upgrade_fee',
        ])
      )
    );
}

/** 单一订单分润计划整体提交，恢复时复用已提交金额；若受益代理有历史退款欠款，同批按 FIFO 自动抵扣核销。 */
export async function postAgentCommissions(
  db: AppDatabase,
  input: { orderNo: string; postings: CommissionPosting[]; amount: number; guard?: SQL; upgrade?: boolean }
) {
  const { orderNo, amount, upgrade, guard, postings } = input;
  const eligibleOrder = and(
    eq(orders.orderNo, orderNo),
    inArray(orders.status, ['processing', 'grouping', 'upstream_pending', 'paid', 'delivered'])
  );
  const agentIds = postings.filter((p) => p.amount > 0).map((p) => p.beneficiaryAgentId);
  let prevSnapshot: ReceivableSnapshotSignature | null = null;
  let prevPlannedTargets: Array<{ agentId: number; items: PlannedReceivableOffset[] }> = [];

  for (let attempt = 0; attempt < RECEIVABLE_OFFSET_MAX_ATTEMPTS; attempt++) {
    const receivablesMap = await listOpenCommissionReceivablesByAgentIds(db, agentIds);
    if (prevSnapshot && !hasReceivableSnapshotChanged(prevSnapshot, receivablesMap, prevPlannedTargets)) {
      break;
    }
    const currentSnapshot = buildReceivableSnapshotSignature(receivablesMap);
    const offsetByIndex = new Map<number, PlannedReceivableOffset[]>();
    const offsetGuards: SQL[] = [];
    const currentPlannedTargets: Array<{ agentId: number; items: PlannedReceivableOffset[] }> = [];

    for (const [idx, entry] of postings.entries()) {
      if (entry.amount <= 0) continue;
      const openList = receivablesMap.get(entry.beneficiaryAgentId);
      if (!openList || openList.length === 0) continue;
      const planned = planReceivableOffsets(openList, entry.amount);
      if (planned.items.length > 0) {
        offsetByIndex.set(idx, planned.items);
        currentPlannedTargets.push({ agentId: entry.beneficiaryAgentId, items: planned.items });
        offsetGuards.push(...buildReceivableOffsetWhenGuards(db, entry.beneficiaryAgentId, planned.items));
      }
    }

    const result = await commitWalletEvent(
      db,
      {
        eventKey: walletEventKey(upgrade ? 'agent-upgrade-commission' : 'order-commissions', orderNo),
        amount,
        when: and(
          guard,
          upgrade ? undefined : exists(db.select({ id: orders.id }).from(orders).where(eligibleOrder)),
          ...postings.map((entry) => accountCanPost(db, entry.userId, entry.amount)),
          ...offsetGuards
        ),
      },
      (owned) => [
        ...postings.flatMap((entry, idx) => {
          const offsets = offsetByIndex.get(idx) ?? [];
          return [
            db
              .update(agents)
              .set({
                totalRevenue: sql`round(${agents.totalRevenue} + ${entry.revenue}, 2)`,
                totalCommission: sql`round(${agents.totalCommission} + ${entry.amount}, 2)`,
              })
              .where(and(eq(agents.id, entry.beneficiaryAgentId), eq(agents.userId, entry.userId), owned)),
            ...(!entry.amount
              ? []
              : walletPosting(db, owned, {
                  userId: entry.userId,
                  type: 'commission',
                  amount: entry.amount,
                  refNo: orderNo,
                  note: entry.walletNote,
                })),
            db.insert(commissionLedger).select(sql`
            select null, ${orderNo}, ${entry.beneficiaryAgentId}, ${entry.sourceAgentId},
            ${entry.hopDistance ?? 0}, ${entry.rewardType ?? 'direct_sale'}, ${entry.amount},
            ${entry.note ?? ''}, datetime('now') where ${owned}
          `),
            ...(offsets.length > 0
              ? buildReceivableOffsetSteps(db, owned, {
                  agentId: entry.beneficiaryAgentId,
                  userId: entry.userId,
                  sourceRefNo: orderNo,
                  offsets,
                  walletMode: 'commission_earn',
                })
              : []),
          ];
        }),
        ...(upgrade
          ? []
          : [db.update(orders).set({ commissionAmount: amount }).where(and(eligibleOrder, owned))]),
      ]
    );

    if (result.applied || result.amount !== null || offsetGuards.length === 0) {
      return result;
    }
    prevSnapshot = currentSnapshot;
    prevPlannedTargets = currentPlannedTargets;
  }

  return { applied: false, amount: null };
}
