import { and, eq, exists, sql } from 'drizzle-orm';
import { rechargeCdks } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { getUserBalance } from './wallet.repo';
import { accountCanPost, commitWalletEvent, walletEventKey, walletPosting } from './wallet-event.repo';

export async function redeemCdkWithWalletPosting(
  db: AppDatabase,
  input: { cdk: typeof rechargeCdks.$inferSelect; userId: number; email: string }
) {
  const { cdk, userId, email } = input;
  const redeemable = and(
    eq(rechargeCdks.id, cdk.id),
    eq(rechargeCdks.amount, cdk.amount),
    eq(rechargeCdks.status, 'available')
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('cdk-redeem', cdk.id),
      amount: cdk.amount,
      when: and(
        accountCanPost(db, userId, cdk.amount),
        exists(db.select({ id: rechargeCdks.id }).from(rechargeCdks).where(redeemable))
      ),
    },
    (owned) => [
      ...walletPosting(db, owned, {
        userId,
        type: 'cdk',
        amount: cdk.amount,
        refNo: cdk.code,
        note: '充值卡密兑换成功',
      }),
      db
        .update(rechargeCdks)
        .set({
          status: 'used',
          usedByUserId: userId,
          usedByEmail: email,
          usedAt: sql`datetime('now')`,
        })
        .where(and(redeemable, owned)),
    ]
  );
  return event.applied ? getUserBalance(db, userId) : null;
}

/** 沙盒模式免回调直充原子写入余额与钱包流水。 */
export async function postSandboxRechargeWithWalletPosting(
  db: AppDatabase,
  input: { refNo: string; userId: number; amount: number; paymentMethod: string }
): Promise<number | null> {
  const { refNo, userId, amount, paymentMethod } = input;
  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('sandbox-recharge', refNo),
      amount,
      when: accountCanPost(db, userId, amount),
    },
    (owned) =>
      walletPosting(db, owned, {
        userId,
        type: 'recharge',
        amount,
        refNo,
        note: `充值中心在线充值（通道：${paymentMethod}）`,
      })
  );
  return event.applied ? getUserBalance(db, userId) : null;
}
