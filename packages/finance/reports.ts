import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

const day = z.iso.date().refine((s) => s >= '0001-01-01');
export const period = z
  .object({ from: day, to: day })
  .refine(({ from, to }) => from < to && Date.parse(to) - Date.parse(from) <= 366 * 86400000);

export async function dailyReport(
  tx: PostgresJsDatabase,
  tenant: string,
  { from, to }: z.infer<typeof period>
) {
  const daily = await tx.execute(sql`
    WITH days AS (
      SELECT ${from}::date+i AS day FROM generate_series(0,${to}::date-${from}::date-1) i
    ), flow AS (
      SELECT (posted_at AT TIME ZONE 'UTC')::date AS day,
        sum(CASE WHEN credit='tier_income' THEN cents WHEN debit='tier_income' THEN -cents ELSE 0 END) AS tier_income,
        sum(CASE WHEN credit='sales' THEN cents WHEN debit='sales' THEN -cents ELSE 0 END) AS sales,
        sum(CASE WHEN debit IN ('cost_of_sales','warranty_cost','service_cost','voucher_expense','promo_expense') THEN cents WHEN credit='promo_expense' THEN -cents ELSE 0 END) AS cost,
        sum(CASE WHEN debit='commission' THEN cents WHEN credit='commission' THEN -cents ELSE 0 END) AS commission,
        sum(CASE WHEN debit IN ('stripe_clearance','alipay_clearance','epay_clearance','usdt_clearance') THEN cents ELSE 0 END) AS topups,
        sum(CASE WHEN (debit,credit) IN (('stripe_refund_pending','stripe_clearance'),
          ('alipay_refund_pending','alipay_clearance'),('epay_refund_pending','epay_clearance'),('usdt_refund_pending','usdt_clearance')) THEN cents ELSE 0 END) AS returned,
        sum(CASE WHEN debit='payout_pending' AND credit='cash' THEN cents ELSE 0 END) AS payouts,
        sum(CASE WHEN credit='upstream_wallet' THEN cents ELSE 0 END) AS procurement,
        sum(CASE WHEN debit IN ('unearned','sales') AND credit LIKE 'wallet:%' THEN cents ELSE 0 END) AS refunds
      FROM ledger_entries WHERE tenant=${tenant}
        AND posted_at >= (${from}::date::timestamp AT TIME ZONE 'UTC')
        AND posted_at < (${to}::date::timestamp AT TIME ZONE 'UTC')
      GROUP BY 1
    )
    SELECT to_char(day,'YYYY-MM-DD') AS day,
      coalesce(sum(sales),0)::text AS sales,
      coalesce(sum(cost),0)::text AS cost,
      coalesce(sum(commission),0)::text AS commission,
      coalesce(sum(tier_income),0)::text AS "tierIncome",
      coalesce(sum(sales+tier_income-cost-commission),0)::text AS profit,
      coalesce(sum(topups),0)::text AS topups,
      coalesce(sum(returned),0)::text AS "returns",
      coalesce(sum(payouts),0)::text AS payouts,
      coalesce(sum(procurement),0)::text AS procurement,
      coalesce(sum(refunds),0)::text AS refunds
    FROM days LEFT JOIN flow USING(day)
    GROUP BY GROUPING SETS ((day),()) ORDER BY day DESC NULLS FIRST`);
  return daily;
}
/** 按入账日归属。充值、打款与采购是资金流动，和确认收入及销售成本分开显示。 */
export function reports(db: PostgresJsDatabase, tenant: string, { from, to }: z.infer<typeof period>) {
  return db.transaction(
    async (tx) => {
      const daily = await dailyReport(tx, tenant, { from, to });
      const [status] = await tx.execute(sql`SELECT checked_at AS at,issues,
     checked_at < transaction_timestamp()-interval '35 minutes' AS stale
     FROM finance_status WHERE tenant=${tenant}`);
      const alerts = await tx.execute(sql`SELECT id::text,checked_at AS at,issues,samples FROM finance_alerts
      WHERE tenant=${tenant} ORDER BY checked_at DESC,id DESC LIMIT 10`);
      return { from, to, total: daily[0], days: daily.slice(1), status: status ?? null, alerts };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
