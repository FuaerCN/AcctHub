import { addMoney, roundCurrency, subMoney } from '@shared/domain/money';
import { and, asc, eq, exists, gte, inArray, type SQL, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { commissionLedger, refundCommissionRecoveries } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { walletPosting } from '../account/wallet-event.repo';

type Statement = BatchItem<'sqlite'>;

export interface OpenCommissionReceivable {
  orderNo: string;
  beneficiaryAgentId: number;
  userId: number;
  assessedAmount: number;
  recoveredAmount: number;
  receivableAmount: number;
}

export interface PlannedReceivableOffset {
  orderNo: string;
  offsetAmt: number;
}

/** D1 单库串行模式下欠款核销并发 CAS 重试上限（可承载 12 并发同代理核销收敛）。 */
export const RECEIVABLE_OFFSET_MAX_ATTEMPTS = 12;

export type ReceivableSnapshotSignature = Map<string, number>;

/** 从刚查出的未核销欠款集合构建 `${agentId}:${orderNo} -> receivableAmount` 快照签名（须在 planReceivableOffsets 前调用）。 */
export function buildReceivableSnapshotSignature(
  receivablesMap: Map<number, OpenCommissionReceivable[]>
): ReceivableSnapshotSignature {
  const signature: ReceivableSnapshotSignature = new Map();
  for (const [agentId, list] of receivablesMap.entries()) {
    for (const item of list) {
      signature.set(`${agentId}:${item.orderNo}`, item.receivableAmount);
    }
  }
  return signature;
}

/**
 * 判定上一轮参与抵扣规划的欠款行在重查后是否发生变动：
 * 因 `receivable_amount` 单调不增，若上一轮 planned.items 对应每一项余额仍相等，则说明失败非欠款 CAS 冲突。
 */
export function hasReceivableSnapshotChanged(
  prevSignature: ReceivableSnapshotSignature,
  currentReceivablesMap: Map<number, OpenCommissionReceivable[]>,
  prevPlannedTargets?: Array<{ agentId: number; items: PlannedReceivableOffset[] }>
): boolean {
  const currentSignature = buildReceivableSnapshotSignature(currentReceivablesMap);
  if (prevPlannedTargets) {
    for (const target of prevPlannedTargets) {
      for (const item of target.items) {
        const key = `${target.agentId}:${item.orderNo}`;
        const prevAmount = prevSignature.get(key) ?? 0;
        const currentAmount = currentSignature.get(key) ?? 0;
        if (currentAmount !== prevAmount) return true;
      }
    }
    return false;
  }
  if (prevSignature.size === 0) return false;
  for (const [key, prevAmount] of prevSignature.entries()) {
    const currentAmount = currentSignature.get(key) ?? 0;
    if (currentAmount !== prevAmount) return true;
  }
  return false;
}

/** 按受益代理 ID 批量读取尚有待核销欠款（receivable_amount >= 0.01）的退款追回台账，按订单号升序 FIFO 排列。 */
export async function listOpenCommissionReceivablesByAgentIds(
  db: AppDatabase,
  agentIds: number[]
): Promise<Map<number, OpenCommissionReceivable[]>> {
  const uniqueIds = [...new Set(agentIds.filter((id) => Number.isInteger(id) && id > 0))];
  const map = new Map<number, OpenCommissionReceivable[]>();
  if (uniqueIds.length === 0) return map;

  const rows = await db
    .select({
      orderNo: refundCommissionRecoveries.orderNo,
      beneficiaryAgentId: refundCommissionRecoveries.beneficiaryAgentId,
      userId: refundCommissionRecoveries.userId,
      assessedAmount: refundCommissionRecoveries.assessedAmount,
      recoveredAmount: refundCommissionRecoveries.recoveredAmount,
      receivableAmount: refundCommissionRecoveries.receivableAmount,
    })
    .from(refundCommissionRecoveries)
    .where(
      and(
        inArray(refundCommissionRecoveries.beneficiaryAgentId, uniqueIds),
        gte(refundCommissionRecoveries.receivableAmount, 0.01)
      )
    )
    .orderBy(asc(refundCommissionRecoveries.beneficiaryAgentId), asc(refundCommissionRecoveries.orderNo));

  for (const row of rows) {
    const list = map.get(row.beneficiaryAgentId) ?? [];
    list.push({
      ...row,
      assessedAmount: roundCurrency(row.assessedAmount),
      recoveredAmount: roundCurrency(row.recoveredAmount),
      receivableAmount: roundCurrency(row.receivableAmount),
    });
    map.set(row.beneficiaryAgentId, list);
  }
  return map;
}

/** 查询单个代理当前未核销的退款分润欠款总额。 */
export async function getAgentTotalReceivableRepo(db: AppDatabase, agentId: number): Promise<number> {
  if (!Number.isInteger(agentId) || agentId <= 0) return 0;
  const [row] = await db
    .select({
      total: sql<number>`COALESCE(ROUND(SUM(${refundCommissionRecoveries.receivableAmount}), 2), 0)`,
    })
    .from(refundCommissionRecoveries)
    .where(
      and(
        eq(refundCommissionRecoveries.beneficiaryAgentId, agentId),
        gte(refundCommissionRecoveries.receivableAmount, 0.01)
      )
    );
  return roundCurrency(Number(row?.total || 0));
}

/** 按 FIFO 顺序规划本次最多可抵扣的历史欠款明细，并同步扣减内存中的剩余待核销额。 */
export function planReceivableOffsets(
  receivables: OpenCommissionReceivable[],
  maxOffsetAmount: number
): { totalOffset: number; items: PlannedReceivableOffset[] } {
  let remaining = roundCurrency(Math.max(0, maxOffsetAmount));
  let totalOffset = 0;
  const items: PlannedReceivableOffset[] = [];

  for (const r of receivables) {
    if (remaining <= 0) break;
    if (r.receivableAmount < 0.01) continue;
    const offsetAmt = roundCurrency(Math.min(remaining, r.receivableAmount));
    if (offsetAmt <= 0) continue;
    items.push({ orderNo: r.orderNo, offsetAmt });
    totalOffset = addMoney(totalOffset, offsetAmt);
    remaining = subMoney(remaining, offsetAmt);
    r.receivableAmount = subMoney(r.receivableAmount, offsetAmt);
  }

  return { totalOffset, items };
}

/** 构建欠款核销在 commitWalletEvent.when 中的并发 CAS 前置守卫。 */
export function buildReceivableOffsetWhenGuards(
  db: AppDatabase,
  agentId: number,
  offsets: PlannedReceivableOffset[]
): SQL[] {
  return offsets.map((item) =>
    exists(
      db
        .select({ orderNo: refundCommissionRecoveries.orderNo })
        .from(refundCommissionRecoveries)
        .where(
          and(
            eq(refundCommissionRecoveries.orderNo, item.orderNo),
            eq(refundCommissionRecoveries.beneficiaryAgentId, agentId),
            sql`${refundCommissionRecoveries.receivableAmount} >= ${item.offsetAmt} - 0.001`
          )
        )
    )
  );
}

/** 构建核销历史欠款的 D1 原子批处理步骤（同步更新追回台账、原退款单佣金冲正账本与钱包流水）。 */
export function buildReceivableOffsetSteps(
  db: AppDatabase,
  owned: SQL,
  opts: {
    agentId: number;
    userId: number;
    sourceRefNo: string;
    offsets: PlannedReceivableOffset[];
    walletMode: 'commission_earn' | 'withdrawal_create' | 'withdrawal_paid';
    withdrawalId?: number;
  }
): Statement[] {
  const { agentId, userId, sourceRefNo, offsets, walletMode, withdrawalId } = opts;
  const steps: Statement[] = [];

  for (const item of offsets) {
    steps.push(
      db
        .update(refundCommissionRecoveries)
        .set({
          recoveredAmount: sql`round(${refundCommissionRecoveries.recoveredAmount} + ${item.offsetAmt}, 2)`,
          receivableAmount: sql`MAX(0, round(${refundCommissionRecoveries.receivableAmount} - ${item.offsetAmt}, 2))`,
        })
        .where(
          and(
            eq(refundCommissionRecoveries.orderNo, item.orderNo),
            eq(refundCommissionRecoveries.beneficiaryAgentId, agentId),
            sql`${refundCommissionRecoveries.receivableAmount} >= ${item.offsetAmt} - 0.001`,
            owned
          )
        ),
      db.insert(commissionLedger).select(sql`
        select null, ${item.orderNo}, ${agentId}, ${agentId}, 0, 'refund_reversal', ${-item.offsetAmt},
        ${`自动抵扣历史退款分润欠款（来源：${sourceRefNo}）`}, datetime('now') where ${owned}
      `)
    );

    if (walletMode === 'withdrawal_paid') {
      const wdRef = withdrawalId !== undefined ? `WD-${withdrawalId}` : sourceRefNo;
      steps.push(
        ...walletPosting(db, owned, {
          userId,
          amount: item.offsetAmt,
          type: 'withdraw_refund',
          refNo: wdRef,
          note: `提现打款时从冻结额解冻并抵扣退款欠款（原单：${item.orderNo}）`,
        }),
        ...walletPosting(db, owned, {
          userId,
          amount: -item.offsetAmt,
          type: 'commission_clawback',
          refNo: item.orderNo,
          note: `提现打款自动核销历史退款分润欠款（关联：${wdRef}）`,
        })
      );
    } else {
      steps.push(
        ...walletPosting(db, owned, {
          userId,
          amount: -item.offsetAmt,
          type: 'commission_clawback',
          refNo: item.orderNo,
          note: `自动抵扣历史退款分润欠款（关联：${sourceRefNo}）`,
        })
      );
    }
  }

  return steps;
}
