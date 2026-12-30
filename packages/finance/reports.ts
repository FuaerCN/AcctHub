import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { reconcile } from '../ledger/index.ts';
import { checkFinance, checkPurchases } from './reconcile.ts';

const day = z.iso.date().refine((s) => s >= '0001-01-01');
export const period = z
  .object({ from: day, to: day })
  .refine(({ from, to }) => from < to && Date.parse(to) - Date.parse(from) <= 366 * 86400000);

const earnings = sql`sum(CASE WHEN credit='fee_income' THEN cents WHEN debit='fee_income' THEN -cents ELSE 0 END) AS fee_income,
        sum(CASE WHEN credit='tier_income' THEN cents WHEN debit='tier_income' THEN -cents ELSE 0 END) AS tier_income,
        sum(CASE WHEN credit='sales' THEN cents WHEN debit='sales' THEN -cents ELSE 0 END) AS sales,
        sum(CASE WHEN debit IN ('cost_of_sales','warranty_cost','service_cost','voucher_expense','promo_expense','service_expense','processing_expense') THEN cents WHEN credit IN ('cost_of_sales','warranty_cost','service_cost','voucher_expense','promo_expense','service_expense','processing_expense') THEN -cents ELSE 0 END) AS cost,
        sum(CASE WHEN debit='commission' THEN cents WHEN credit='commission' THEN -cents ELSE 0 END) AS commission`;
const totals = sql`coalesce(sum(sales),0)::text AS sales,
      coalesce(sum(cost),0)::text AS cost,
      coalesce(sum(commission),0)::text AS commission,
      coalesce(sum(tier_income),0)::text AS "tierIncome",
      coalesce(sum(fee_income),0)::text AS "feeIncome",
      coalesce(sum(sales+fee_income+tier_income-cost-commission),0)::text AS profit`;
export async function overview(tx: PostgresJsDatabase, tenant: string) {
  const [report] =
    await tx.execute(sql`with flow as (select ${earnings} from ledger_entries where tenant=${tenant}
 union all select 0,0,0,coalesce(sum(expense),0),0 from owner_fee_expenses where tenant=${tenant}) select ${totals} from flow`);
  return report;
}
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
        ${earnings},
        sum(CASE WHEN debit IN ('stripe_clearance','alipay_clearance','epay_clearance','usdt_clearance') THEN cents ELSE 0 END) AS topups,
        sum(CASE WHEN (debit,credit) IN (('stripe_refund_pending','stripe_clearance'),
          ('alipay_refund_pending','alipay_clearance'),('epay_refund_pending','epay_clearance'),('usdt_refund_pending','usdt_clearance')) THEN cents ELSE 0 END) AS returned,
        sum(CASE WHEN debit='payout_pending' AND credit='cash' THEN cents ELSE 0 END) AS payouts,
        sum(CASE WHEN credit='upstream_wallet' THEN cents ELSE 0 END) AS procurement,
        sum(CASE WHEN (debit IN ('unearned','sales') AND credit LIKE 'wallet:%') OR split_part(event,':',1)='partial_channel' THEN cents ELSE 0 END) AS refunds
      FROM ledger_entries WHERE tenant=${tenant}
        AND posted_at >= (${from}::date::timestamp AT TIME ZONE 'UTC')
        AND posted_at < (${to}::date::timestamp AT TIME ZONE 'UTC')
      GROUP BY 1
      UNION ALL SELECT (posted_at AT TIME ZONE 'UTC')::date,0,0,0,sum(expense),0,0,0,0,0,0 FROM owner_fee_expenses WHERE tenant=${tenant} AND posted_at >= (${from}::date::timestamp AT TIME ZONE 'UTC') AND posted_at < (${to}::date::timestamp AT TIME ZONE 'UTC') GROUP BY 1
    )
    SELECT to_char(day,'YYYY-MM-DD') AS day,
      ${totals},
      coalesce(sum(topups),0)::text AS topups,
      coalesce(sum(returned),0)::text AS "returns",
      coalesce(sum(payouts),0)::text AS payouts,
      coalesce(sum(procurement),0)::text AS procurement,
      coalesce(sum(refunds),0)::text AS refunds
    FROM days LEFT JOIN flow USING(day)
    GROUP BY GROUPING SETS ((day),()) ORDER BY day DESC NULLS FIRST`);
  return daily;
}
// 店铺损益沿用日报口径，另列费用构成。时间范围为 UTC 左闭右开，退款和采购冲正只计一次。
export async function operatingStatement(
  tx: PostgresJsDatabase,
  tenant: string,
  range: z.infer<typeof period>
) {
  const [total] = await dailyReport(tx, tenant, range);
  const [parts] = await tx.execute(sql`
 with entries as (
   select debit,credit,cents from ledger_entries where tenant=${tenant}
    and posted_at>=${range.from}::date::timestamp at time zone 'UTC'
    and posted_at<${range.to}::date::timestamp at time zone 'UTC'
 ), expense as (
   select account,sum(value) as amount from entries
   cross join lateral (values(debit,cents),(credit,-cents)) as lines(account,value)
   where account in ('cost_of_sales','processing_expense','warranty_cost','service_cost','promo_expense','voucher_expense','service_expense')
   group by account
 )
 select
  (select coalesce(sum(cents),0)::text from entries where debit='sales') as reversed,
  coalesce(sum(amount) filter(where account='cost_of_sales'),0)::text as merchandise,
  coalesce(sum(amount) filter(where account='processing_expense'),0)::text as processing,
  coalesce(sum(amount) filter(where account in ('warranty_cost','service_cost')),0)::text as support,
  coalesce(sum(amount) filter(where account in ('promo_expense','voucher_expense')),0)::text as marketing,
  (coalesce(sum(amount) filter(where account='service_expense'),0)+
   (select coalesce(sum(expense),0) from owner_fee_expenses where tenant=${tenant}
     and posted_at>=${range.from}::date::timestamp at time zone 'UTC'
     and posted_at<${range.to}::date::timestamp at time zone 'UTC'))::text as fees
 from expense`);
  return { ...total, ...parts };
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

// 会员负债是快照。利润、订单量和现金流按 UTC 过账日期统计，不将余额支付再次计为现金流入。
export function reconciliation(db: PostgresJsDatabase, tenant: string, days: number) {
  return db.transaction(
    async (tx) => {
      const [shop] = await tx.execute<{
        slug: string;
        brand: string;
        today: string;
        first: string;
        tomorrow: string;
      }>(sql`
      select slug,brand,d::text as today,(d+1)::text as tomorrow,
      case when ${days}::int>0 then (d-${days}::int+1)::text else
        coalesce((select min(posted_at at time zone 'UTC')::date::text from ledger_entries where tenant=${tenant}),d::text) end as first
      from tenants cross join (select (transaction_timestamp() at time zone 'UTC')::date as d) period where tenant=${tenant}`);
      const [total, ...daily] = await dailyReport(tx, tenant, { from: shop.first, to: shop.tomorrow });
      const range = sql`posted_at>=${shop.first}::date::timestamp at time zone 'UTC' and posted_at<${shop.tomorrow}::date::timestamp at time zone 'UTC'`;
      const activity = await tx.execute(sql`select to_char(posted_at at time zone 'UTC','YYYY-MM-DD') as day,
     count(*) filter(where credit='sales')::int as sold,
     count(*) filter(where credit='tier_income')::int as upgrades,
     count(*) filter(where debit in ('sales','unearned') and credit like 'wallet:%')::int as refunded,
     coalesce(sum(cents) filter(where event like 'tier_reward:%'),0)::text as reward,
     coalesce(sum(cents) filter(where debit='voucher_expense'),0)::text as vouchers,
     coalesce(sum(cents) filter(where event like 'promo_spend:%'),0)::text as promo
     from ledger_entries where tenant=${tenant} and ${range} group by 1`);
      const [snapshot] = await tx.execute(sql`
     select coalesce(sum(w.cents) filter(where a.role='agent'),0)::text as agents,
      coalesce(sum(w.cents) filter(where a.role<>'agent'),0)::text as others,
      coalesce(sum(greatest(b.cents,0)),0)::text as promo,
      (select coalesce(sum(remaining),0)::text from commission_debts where tenant=${tenant}) as debt,
      (select count(*)::int from commission_debts where tenant=${tenant} and remaining>0) as debts,
      (select count(*)::int from checkouts where tenant=${tenant} and state='pending' and expires_at>clock_timestamp()) as pending,
      (select coalesce(sum(cents),0)::text from withdrawals where tenant=${tenant} and state in ('pending','approved')) as withdrawals,
      (select coalesce(sum(discount),0)::text from purchases where tenant=${tenant} and coupon is not null and state='claimed'
        and finished_at>=${shop.first}::date::timestamp at time zone 'UTC' and finished_at<${shop.tomorrow}::date::timestamp at time zone 'UTC') as discounts
     from accounts a left join ledger_balances w on w.tenant=a.tenant::text and w.account='wallet:'||a.buyer
     left join ledger_balances b on b.tenant=a.tenant::text and b.account='promo:'||a.buyer where a.tenant=${tenant}`);
      const balances = await reconcile(tx, tenant);
      const orders = await checkPurchases(tx, tenant);
      const events = await checkFinance(tx, tenant);
      const [negative] = await tx.execute<{
        count: number;
      }>(sql`select count(*)::int as count from ledger_balances
       where tenant=${tenant} and account like 'wallet:%' and cents<0`);
      const mismatches = (pattern: RegExp) => events.filter((row) => pattern.test(String(row.event))).length;
      const checks = {
        commission_overflow: mismatches(/^commission(_invalid)?:/),
        refund_reversal:
          orders.filter((row) => row.event.startsWith('refund:')).length +
          mismatches(
            /^(reversal|invalid_reversal|overpaid|clawback|offset|return_\w+|route_\w+|partial_\w+):/
          ),
        negative_balance: negative.count,
        async_payment_sync: mismatches(/^(topup|epay|alipay|usdt|tier_fee|route_invalid):/),
        promo_ledger_conservation:
          balances.filter((row) => row.account.startsWith('promo:')).length +
          mismatches(/^promo_/) +
          orders.filter((row) => row.event.startsWith('promo_')).length,
        wallet_ledger_conservation: balances.filter((row) => row.account.startsWith('wallet:')).length,
        l1_orphan_deductions: orders.filter((row) => row.actual !== null && row.expected === null).length,
        wallets: balances.length,
        orders: orders.length,
        events: events.length,
      };
      return { shop, total, daily, activity, snapshot, checks };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
