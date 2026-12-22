import { addMoney, subMoney } from '@shared/domain/money';
import { and, eq, exists, sql } from 'drizzle-orm';
import { agents, agentWithdrawals, walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { getUserBalance } from '../account/wallet.repo';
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
  type OpenCommissionReceivable,
  type PlannedReceivableOffset,
  planReceivableOffsets,
  RECEIVABLE_OFFSET_MAX_ATTEMPTS,
  type ReceivableSnapshotSignature,
} from '../refund/recovery-offset.repo';

export type CreateWithdrawalPostingResult =
  | { ok: true; id: number; balance: number; offsetAmount: number }
  | {
      ok: false;
      reason: 'RECEIVABLE_INSUFFICIENT_BALANCE' | 'INSUFFICIENT_BALANCE';
      balance: number;
      totalReceivable: number;
    };

export async function createWithdrawalWithWalletPosting(
  db: AppDatabase,
  input: {
    agentId: number;
    userId: number;
    amount: number;
    feeRate: number;
    feeAmount: number;
    netAmount: number;
    channel: string;
    accountInfo: string;
    accountName: string;
  }
): Promise<CreateWithdrawalPostingResult> {
  const { agentId, userId, amount, feeRate, feeAmount, netAmount, channel, accountInfo, accountName } = input;
  const activeAgent = db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.userId, userId), eq(agents.status, 'active')));
  const feeNote =
    feeAmount > 0 ? `（手续费 ${feeRate}% = ¥${feeAmount.toFixed(2)}，实付 ¥${netAmount.toFixed(2)}）` : '';

  let prevSnapshot: ReceivableSnapshotSignature | null = null;
  let prevPlannedItems: PlannedReceivableOffset[] = [];
  let prevBalance: number | null = null;
  let lastState: { openReceivables: OpenCommissionReceivable[]; balance: number } | null = null;
  let shortCircuited = false;

  for (let attempt = 0; attempt < RECEIVABLE_OFFSET_MAX_ATTEMPTS; attempt++) {
    const [receivablesMap, currentBalance] = await Promise.all([
      listOpenCommissionReceivablesByAgentIds(db, [agentId]),
      getUserBalance(db, userId),
    ]);
    const openReceivables = receivablesMap.get(agentId) ?? [];
    lastState = { openReceivables, balance: currentBalance };
    if (
      prevSnapshot &&
      prevBalance !== null &&
      currentBalance === prevBalance &&
      !hasReceivableSnapshotChanged(prevSnapshot, receivablesMap, [{ agentId, items: prevPlannedItems }])
    ) {
      shortCircuited = true;
      break;
    }
    const currentSnapshot = buildReceivableSnapshotSignature(receivablesMap);
    const totalReceivable = openReceivables.reduce((sum, r) => addMoney(sum, r.receivableAmount), 0);
    const totalRequired = addMoney(amount, totalReceivable);

    if (currentBalance < totalRequired) {
      return {
        ok: false,
        reason: totalReceivable > 0 ? 'RECEIVABLE_INSUFFICIENT_BALANCE' : 'INSUFFICIENT_BALANCE',
        balance: currentBalance,
        totalReceivable,
      };
    }

    const planned = planReceivableOffsets(openReceivables, totalReceivable);
    const eventKey = walletEventKey('withdrawal-create', crypto.randomUUID());
    const createdId = db
      .select({ id: walletEvents.amount })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, eventKey));

    const event = await commitWalletEvent(
      db,
      {
        eventKey,
        when: and(
          exists(activeAgent),
          accountCanPost(db, userId, -addMoney(amount, planned.totalOffset)),
          ...buildReceivableOffsetWhenGuards(db, agentId, planned.items)
        ),
      },
      (owned) => [
        db.insert(agentWithdrawals).select(sql`
        select null, ${agentId}, ${userId}, ${amount}, ${channel}, ${accountInfo}, ${accountName},
        'pending', '', datetime('now'), null, ${feeRate}, ${feeAmount}, ${netAmount} where ${owned}
      `),
        // 保存刚生成的业务编号，使流水仍使用既有的 WD-编号关联。
        db
          .update(walletEvents)
          .set({ amount: sql`last_insert_rowid()` })
          .where(and(eq(walletEvents.eventKey, eventKey), owned)),
        ...(planned.items.length > 0
          ? buildReceivableOffsetSteps(db, owned, {
              agentId,
              userId,
              sourceRefNo: `提现申请(${channel})`,
              offsets: planned.items,
              walletMode: 'withdrawal_create',
            })
          : []),
        ...walletPosting(db, owned, {
          userId,
          amount: -amount,
          type: 'withdraw',
          refNo: sql`'WD-' || cast((${createdId}) as integer)`,
          note: `申请收益提现（${channel}）${feeNote}`,
        }),
      ]
    );

    if (event.applied && event.amount) {
      return {
        ok: true,
        id: event.amount,
        balance: await getUserBalance(db, userId),
        offsetAmount: planned.totalOffset,
      };
    }
    if (planned.items.length === 0) break;
    prevSnapshot = currentSnapshot;
    prevPlannedItems = planned.items;
    prevBalance = currentBalance;
  }

  const [latestMap, latestBalance] =
    shortCircuited && lastState
      ? [new Map([[agentId, lastState.openReceivables]]), lastState.balance]
      : await Promise.all([
          listOpenCommissionReceivablesByAgentIds(db, [agentId]),
          getUserBalance(db, userId),
        ]);
  const latestReceivable = (latestMap.get(agentId) ?? []).reduce(
    (sum, r) => addMoney(sum, r.receivableAmount),
    0
  );
  return {
    ok: false,
    reason: latestReceivable > 0 ? 'RECEIVABLE_INSUFFICIENT_BALANCE' : 'INSUFFICIENT_BALANCE',
    balance: latestBalance,
    totalReceivable: latestReceivable,
  };
}

export async function rejectWithdrawalWithWalletPosting(
  db: AppDatabase,
  withdrawal: typeof agentWithdrawals.$inferSelect,
  adminNote: string
) {
  const { id, userId, amount } = withdrawal;
  const pending = and(eq(agentWithdrawals.id, id), eq(agentWithdrawals.status, 'pending'));
  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('withdrawal-reject', id),
      amount,
      when: and(
        accountCanPost(db, userId, amount),
        exists(db.select({ id: agentWithdrawals.id }).from(agentWithdrawals).where(pending))
      ),
    },
    (owned) => [
      ...walletPosting(db, owned, {
        userId,
        amount,
        type: 'withdraw_refund',
        refNo: `WD-${id}`,
        note: `提现申请被驳回，自动退回余额（${adminNote || '审核未通过'}）`,
      }),
      db
        .update(agentWithdrawals)
        .set({ status: 'rejected', adminNote, processedAt: sql`datetime('now')` })
        .where(and(pending, owned)),
    ]
  );
  return event.applied;
}

/** 供 admin.ops.service.ts 复用：审批提现打款（'paid'）时原子抵扣已冻结单生成后新增的退款分润欠款。 */
export async function approveWithdrawalPaidWithReceivableOffsetRepo(
  db: AppDatabase,
  withdrawal: typeof agentWithdrawals.$inferSelect,
  adminNote: string
): Promise<{ applied: boolean; offsetAmount: number; netAmount: number }> {
  const { id, agentId, userId, amount, feeAmount, netAmount } = withdrawal;
  const pending = and(eq(agentWithdrawals.id, id), eq(agentWithdrawals.status, 'pending'));
  const currentNet = netAmount > 0 ? netAmount : subMoney(amount, feeAmount);
  let prevSnapshot: ReceivableSnapshotSignature | null = null;
  let prevPlannedItems: PlannedReceivableOffset[] = [];

  for (let attempt = 0; attempt < RECEIVABLE_OFFSET_MAX_ATTEMPTS; attempt++) {
    const receivablesMap = await listOpenCommissionReceivablesByAgentIds(db, [agentId]);
    if (
      prevSnapshot &&
      !hasReceivableSnapshotChanged(prevSnapshot, receivablesMap, [{ agentId, items: prevPlannedItems }])
    ) {
      break;
    }
    const currentSnapshot = buildReceivableSnapshotSignature(receivablesMap);
    const openReceivables = receivablesMap.get(agentId) ?? [];
    const planned = planReceivableOffsets(openReceivables, currentNet);
    const finalNetAmount = subMoney(currentNet, planned.totalOffset);
    const finalNote =
      planned.totalOffset > 0
        ? `${adminNote ? `${adminNote}；` : ''}已从冻结款自动抵扣退款欠款 ¥${planned.totalOffset.toFixed(2)}`
        : adminNote;

    const event = await commitWalletEvent(
      db,
      {
        eventKey: walletEventKey('withdrawal-paid', id),
        amount: finalNetAmount,
        when: and(
          exists(db.select({ id: agentWithdrawals.id }).from(agentWithdrawals).where(pending)),
          planned.totalOffset > 0 ? accountCanPost(db, userId, planned.totalOffset) : undefined,
          ...buildReceivableOffsetWhenGuards(db, agentId, planned.items)
        ),
      },
      (owned) => [
        ...(planned.items.length > 0
          ? buildReceivableOffsetSteps(db, owned, {
              agentId,
              userId,
              sourceRefNo: `WD-${id}`,
              offsets: planned.items,
              walletMode: 'withdrawal_paid',
              withdrawalId: id,
            })
          : []),
        db
          .update(agentWithdrawals)
          .set({
            status: 'paid',
            netAmount: finalNetAmount,
            adminNote: finalNote,
            processedAt: sql`datetime('now')`,
          })
          .where(and(pending, owned)),
      ]
    );

    if (!event.applied && event.amount !== null) {
      return {
        applied: false,
        offsetAmount: 0,
        netAmount: currentNet,
      };
    }
    if (event.applied || planned.items.length === 0) {
      return {
        applied: event.applied,
        offsetAmount: event.applied ? planned.totalOffset : 0,
        netAmount: event.applied ? finalNetAmount : currentNet,
      };
    }
    prevSnapshot = currentSnapshot;
    prevPlannedItems = planned.items;
  }

  return { applied: false, offsetAmount: 0, netAmount: currentNet };
}
