import { z } from 'zod';
import { api } from '../../../shop';
import type { AdminAuditLogsQuery } from '../../shared/index';
import type { AdminAuditLogRow, FinanceReconciliationResponse } from './admin.types';
import { getAuthRevision } from './http';
import { session } from './orders.api';
import { key, yuan } from './platform';

const money = z.string().regex(/^-?\d+$/);
const ledger = z.object({
  sales: money,
  cost: money,
  commission: money,
  tierIncome: money,
  feeIncome: money,
  profit: money,
  topups: money,
  returns: money,
  payouts: money,
  refunds: money,
});
const statement = z.object({
  shop: z.object({ slug: z.string(), brand: z.string() }),
  total: ledger,
  daily: z.array(ledger.extend({ day: z.string() })),
  activity: z.array(
    z.object({
      day: z.string(),
      sold: z.int(),
      upgrades: z.int(),
      refunded: z.int(),
      reward: money,
      vouchers: money,
      promo: money,
    })
  ),
  snapshot: z.object({
    agents: money,
    others: money,
    promo: money,
    debt: money,
    debts: z.int(),
    pending: z.int(),
    withdrawals: money,
    discounts: money,
  }),
  checks: z.record(z.string(), z.int().nonnegative()),
});
const amount = (value: bigint) => yuan(value.toString());
export async function financeReconciliation(
  days = 30,
  token = session()
): Promise<FinanceReconciliationResponse> {
  const { shop, total, daily, activity, snapshot, checks } = await api(
    statement,
    token,
    `/finance/reconciliation?days=${days}`
  );
  const dates = new Map(activity.map((a) => [a.day, a]));
  const sum = (name: 'reward' | 'vouchers' | 'promo') =>
    activity.reduce((acc, a) => acc + BigInt(a[name]), 0n);
  const count = (name: 'sold' | 'upgrades' | 'refunded') => activity.reduce((acc, a) => acc + a[name], 0);
  const upgrade = BigInt(total.tierIncome) - sum('reward');
  const summary = {
    paid_orders: count('sold'),
    pending_orders: snapshot.pending,
    refunded_orders: count('refunded'),
    gross_gmv: yuan(total.sales),
    total_recognized_revenue: amount(
      BigInt(total.sales) + BigInt(total.feeIncome) + BigInt(total.tierIncome)
    ),
    refunded_amount: yuan(total.refunds),
    coupon_discount_total: yuan(snapshot.discounts),
    promo_discount_total: amount(sum('promo')),
    upstream_cost_total: yuan(total.cost),
    unrecovered_commission_receivable: yuan(snapshot.debt),
    unrecovered_commission_count: snapshot.debts,
    agent_commission_total: yuan(total.commission),
    platform_net_profit: amount(BigInt(total.profit) - upgrade),
    comprehensive_net_profit: yuan(total.profit),
    agent_upgrade_count: count('upgrades'),
    agent_upgrade_total: yuan(total.tierIncome),
    agent_upgrade_parent_share: amount(sum('reward')),
    agent_upgrade_platform_net: amount(upgrade),
    pending_withdrawals: yuan(snapshot.withdrawals),
    paid_withdrawals: yuan(total.payouts),
    cash_inflow_recharge: yuan(total.topups),
    cash_inflow_total: yuan(total.topups),
    cdk_redeemed_total: amount(sum('vouchers')),
    wallet_liability_total: amount(BigInt(snapshot.agents) + BigInt(snapshot.others)),
    wallet_liability_agent: yuan(snapshot.agents),
    wallet_liability_member: yuan(snapshot.others),
    promo_liability_total: yuan(snapshot.promo),
  };
  return {
    days,
    summary,
    daily: daily.map((d) => {
      const a = dates.get(d.day);
      return {
        day: d.day,
        order_count: a?.sold ?? 0,
        upgrade_count: a?.upgrades ?? 0,
        gmv: yuan(d.sales),
        upgrade_total: yuan(d.tierIncome),
        upgrade_platform_net: amount(BigInt(d.tierIncome) - BigInt(a?.reward ?? '0')),
        total_revenue: amount(BigInt(d.sales) + BigInt(d.feeIncome) + BigInt(d.tierIncome)),
        upstream_cost: yuan(d.cost),
        commission: yuan(d.commission),
        refunded: yuan(d.refunds),
        net_profit: yuan(d.profit),
      };
    }),
    by_tenant: [
      {
        tenant_slug: shop.slug,
        brand_name: shop.brand || shop.slug,
        order_count: summary.paid_orders,
        gmv: summary.gross_gmv,
        commission: summary.agent_commission_total,
        upstream_cost: summary.upstream_cost_total,
        net_profit: summary.comprehensive_net_profit,
      },
    ],
    integrity_checks: Object.entries(checks).map(([k, n]) => ({
      key: k,
      label: k,
      passed: n === 0,
      count: n,
      detail: String(n),
    })),
  };
}

type AuditFilters = Partial<Pick<AdminAuditLogsQuery, 'action' | 'target_type' | 'q' | 'days'>> & {
  before?: string;
};
const auditPage = z.object({
  next: z.string().nullable(),
  items: z.array(
    z.object({
      at: z.string(),
      key: z.string(),
      category: z.string(),
      action: z.string(),
      actor: z.string().nullable(),
      target: z.string().nullable(),
      ref: z.string(),
      cents: money.nullable(),
      detail: z.string().nullable(),
      samples: z.array(z.string()),
    })
  ),
});
async function* pages(token: string, filters?: AuditFilters) {
  const now = new Date();
  const day = (n: number) => new Date(now.getTime() + n * 86400000).toISOString().slice(0, 10);
  const p = new URLSearchParams({ from: day(1 - (filters?.days || 30)), to: day(1) });
  if (filters?.action) p.set('action', filters.action);
  if (filters?.target_type) p.set('kind', filters.target_type);
  if (filters?.q) p.set('q', filters.q);
  if (filters?.before) p.set('before', filters.before);
  const revision = getAuthRevision();
  while (true) {
    const { items, next } = await api(auditPage, token, `/audit?${p}`);
    if (revision !== getAuthRevision()) throw new Error('STALE');
    yield { items, next };
    if (!next) return;
    if (next === p.get('before')) throw new Error('INVALID');
    p.set('before', next);
  }
}
export async function auditLogs(
  filters?: AuditFilters
): Promise<{ logs: AdminAuditLogRow[]; next: string | null }> {
  const logs: AdminAuditLogRow[] = [];
  for await (const { items, next } of pages(session(), filters)) {
    for (const row of items)
      logs.push({
        id: key(`${row.at}:${row.key}`),
        actorUserId: row.actor ? key(row.actor) : 0,
        actorEmail: row.actor ?? '—',
        actorRole: '—',
        action: row.action,
        targetType: row.category,
        targetId: row.target ?? '',
        summary: [
          row.category,
          row.ref,
          row.detail,
          row.cents === null ? '' : `¥${yuan(row.cents).toFixed(2)}`,
        ]
          .filter(Boolean)
          .join(' · '),
        beforeJson: '',
        afterJson: JSON.stringify(row, null, 2),
        ip: '',
        userAgent: '',
        requestId: row.ref,
        createdAt: row.at,
      });
    return { logs, next };
  }
  return { logs, next: null };
}
function line(values: string[]) {
  return (
    values.map((v) => `"${/^\s*[=+@-]|^[\t\r\n]/.test(v) ? "'" : ''}${v.replaceAll('"', '""')}"`).join(',') +
    '\r\n'
  );
}
async function csv(token: string, area: 'audit' | 'finance', rows: string[]) {
  if (session() !== token) throw new Error('STALE');
  await api(z.object({ ok: z.literal(true) }), token, '/audit/export', {
    method: 'POST',
    body: JSON.stringify({ area, count: rows.length - 1 }),
  });
  if (session() !== token) throw new Error('STALE');
  return new Blob(['\uFEFF', ...rows], { type: 'text/csv;charset=utf-8' });
}
export async function downloadFinanceCsv(days = 30) {
  const token = session();
  const report = await financeReconciliation(days, token);
  const rows = [
    line([
      'day_utc',
      'orders',
      'sales_cny',
      'tier_income_cny',
      'cost_cny',
      'commission_cny',
      'refunds_cny',
      'profit_cny',
    ]),
  ];
  for (const d of report.daily)
    rows.push(
      line([
        d.day,
        String(d.order_count),
        d.gmv.toFixed(2),
        d.upgrade_total?.toFixed(2) ?? '',
        d.upstream_cost.toFixed(2),
        d.commission.toFixed(2),
        d.refunded.toFixed(2),
        d.net_profit.toFixed(2),
      ])
    );
  return csv(token, 'finance', rows);
}
export async function downloadAuditLogsCsv(filters?: AuditFilters) {
  const token = session();
  const rows = [line(['at_utc', 'category', 'action', 'actor', 'target', 'reference', 'cents', 'detail'])];
  for await (const { items } of pages(token, filters)) {
    for (const r of items)
      rows.push(
        line([
          r.at,
          r.category,
          r.action,
          r.actor ?? '',
          r.target ?? '',
          r.ref,
          r.cents ?? '',
          r.detail ?? '',
        ])
      );
    if (rows.length > 1000001) throw new Error('INVALID');
  }
  return csv(token, 'audit', rows);
}
