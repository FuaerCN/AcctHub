import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

const day = z.iso.date().refine((d) => d >= '0001-01-01');
export const filter = z
  .strictObject({
    from: day,
    to: day,
    group: z
      .enum([
        'all',
        'member',
        'config',
        'branch',
        'catalog',
        'commission',
        'payout',
        'refund',
        'stock',
        'alert',
      ])
      .default('all'),
    id: z.uuid().optional(),
    q: z
      .string()
      .trim()
      .toLowerCase()
      .max(160)
      .refine((v) => !v.includes('\0'))
      .optional(),
    action: z.string().trim().max(80).optional(),
    kind: z
      .enum([
        'products',
        'orders',
        'withdrawals',
        'agents',
        'payment-plugins',
        'settings',
        'upstreams',
        'cdks',
      ])
      .optional(),
    before: z
      .string()
      .max(220)
      .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z\|[a-z0-9:_-]+$/)
      .refine((v) => z.iso.datetime().safeParse(v.split('|')[0]).success && v.slice(0, 4) !== '0000')
      .optional(),
  })
  .refine((v) => v.from < v.to && Date.parse(v.to) - Date.parse(v.from) <= 366 * 86400000);
type Entry = {
  at: string;
  key: string;
  category: string;
  action: string;
  actor: string | null;
  target: string | null;
  ref: string;
  cents: string | null;
  detail: string | null;
  samples: unknown;
};
function sampleIds(value: unknown) {
  if (!value || typeof value !== 'object') return [];
  const ids = new Set<string>();
  for (const [kind, list] of Object.entries(value)) {
    if (!['wallets', 'orders', 'events'].includes(kind) || !Array.isArray(list)) continue;
    for (const item of list.slice(0, 10)) {
      if (typeof item !== 'string') continue;
      const [prefix, id] = item.split(':');
      if (
        [
          'wallet',
          'receivable',
          'reserve',
          'sale',
          'cost',
          'refund',
          'commission',
          'withdraw',
          'reject',
          'paid',
          'warranty',
          'topup',
          'reversal',
          'clawback',
          'upstream',
          'restock',
          'stock',
          'alipay',
          'epay',
          'usdt',
          'return_hold',
          'return_paid',
          'return_release',
          'return_unresolved',
          'adjust',
          'overpaid',
        ].includes(prefix) &&
        z.uuid().safeParse(id).success
      )
        ids.add(id);
    }
  }
  return [...ids];
}

// 统一投影只保留固定枚举、数字、业务编号和时间，不回传备注、配置原文或渠道凭据。
export async function audit(db: PostgresJsDatabase, tenant: string, input: z.infer<typeof filter>) {
  const [stamp, key] = input.before?.split('|') ?? [null, null];
  const id = input.id ?? null;
  const kind = input.kind ?? '';
  const rows = await db.execute<Entry>(sql`
 WITH records(category,action,ts,actor,target,ref,cents,detail,samples) AS (
 SELECT 'member',action,created_at,actor,buyer,request_id::text,nullif(cents,0),NULL::text,NULL::jsonb FROM member_actions WHERE tenant=${tenant}
 UNION ALL SELECT 'member','remove',created_at,actor,buyer,buyer::text,NULL,NULL,NULL FROM member_removals WHERE tenant=${tenant}
 UNION ALL SELECT 'config','refundPolicy',created_at,actor,NULL,version::text,NULL,mode,NULL FROM refund_policies WHERE tenant=${tenant}
 UNION ALL SELECT 'config','issueVoucher',issued_at,issued_by,NULL,id::text,cents,NULL,NULL FROM vouchers WHERE tenant=${tenant}
 UNION ALL SELECT 'config','redeemVoucher',redeemed_at,redeemed_by,NULL,id::text,cents,NULL,NULL FROM vouchers WHERE tenant=${tenant} AND redeemed_at IS NOT NULL
 UNION ALL SELECT 'config','issueCoupon',created_at,issued_by,id,id::text,cents,NULL,NULL FROM coupons WHERE tenant=${tenant} AND created_at IS NOT NULL
 UNION ALL SELECT 'member','resetPassword',created_at,actor,buyer,version::text,NULL,NULL,NULL FROM member_password_changes WHERE tenant=${tenant}
 UNION ALL SELECT 'catalog',action,created_at,actor,coalesce(order_id,sku),id::text,NULL,quantity::text,NULL FROM stock_access_events WHERE tenant=${tenant}
 UNION ALL SELECT 'config',a.action,a.created_at,a.actor,a.target,a.id::text,v.cents,NULL,NULL
 FROM promotion_actions a LEFT JOIN vouchers v ON a.action='revokeVoucher' AND v.tenant=a.tenant AND v.id=a.target
 WHERE a.tenant=${tenant}
 UNION ALL SELECT 'config','revokeVoucher',v.revoked_at,NULL,NULL,v.id::text,v.cents,NULL,NULL FROM vouchers v WHERE v.tenant=${tenant} AND v.revoked_at IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM promotion_actions a WHERE a.tenant=v.tenant AND a.action='revokeVoucher' AND a.target=v.id)
 UNION ALL SELECT 'member','grant',granted_at,granted_by,buyer,buyer::text,NULL,NULL,NULL FROM agent_grants WHERE tenant=${tenant}
 UNION ALL SELECT 'config','resale',created_at,actor,buyer,buyer||':'||version,NULL,bps||' bp',NULL FROM reseller_rates WHERE tenant=${tenant}
 UNION ALL SELECT 'config','referral',created_at,owner_id,NULL,id::text,NULL,bps||' bp',NULL FROM referral_rates WHERE tenant=${tenant}
 UNION ALL SELECT 'config',CASE WHEN paused THEN 'pause' ELSE 'resumeTrade' END,changed_at,buyer,NULL,version::text,NULL,NULL,NULL FROM pause_log WHERE tenant=${tenant}
 UNION ALL SELECT 'config',CASE WHEN published THEN 'article' ELSE 'hideArticle' END,changed_at,actor,id,id||':'||version,NULL,NULL,NULL FROM shop_articles WHERE tenant=${tenant}
 UNION ALL SELECT 'branch','open',created_at,agent,branch,branch::text,NULL,NULL,NULL FROM branches WHERE parent=${tenant}
 UNION ALL SELECT CASE WHEN sku IS NULL THEN 'config' ELSE 'catalog' END,
 CASE WHEN sku IS NULL THEN 'brand' WHEN before_change->'published'=after_change->'published' THEN 'edit'
 WHEN after_change->'published'='true'::jsonb THEN 'publish' ELSE 'hide' END,
 changed_at,actor,sku,coalesce(sku,tenant)||':'||CASE WHEN after_change->>'version' ~ '^[0-9]{1,10}$' THEN after_change->>'version' ELSE '0' END,NULL,NULL,NULL FROM site_changes WHERE tenant=${tenant}
 UNION ALL SELECT 'catalog','locale',reviewed_at,actor,sku,id::text,NULL,locale,NULL FROM locale_reviews WHERE tenant=${tenant}
 UNION ALL SELECT 'stock',CASE WHEN before_change IS NULL THEN 'create' ELSE 'update' END,changed_at,actor,sku,id::text,NULL,
 CASE WHEN after_change->>'available' ~ '^[0-9]{1,10}$' THEN
 (CASE WHEN before_change->>'available' ~ '^[0-9]{1,10}$' THEN before_change->>'available' ELSE '0' END)||' → '||(after_change->>'available') END,NULL
 FROM catalog_changes WHERE tenant=${tenant}
 UNION ALL SELECT 'stock','import',imported_at,actor,sku,request_id::text,cents,NULL,NULL FROM upstream_orders WHERE tenant=${tenant} AND state='imported'
 UNION ALL SELECT 'stock','replace',created_at,actor,order_id,order_id||':'||revision,replacement_cost,NULL,NULL FROM support_events WHERE tenant=${tenant} AND action='replace'
 UNION ALL SELECT 'commission','settle',p.finished_at,NULL,c.beneficiary,p.id::text,c.cents,c.bps||' bp',NULL
 FROM commission_plan c JOIN purchases p ON p.tenant=c.tenant AND p.id=c.purchase WHERE c.tenant=${tenant} AND p.state='claimed' AND c.cents>0
 UNION ALL SELECT 'commission','clawback',created_at,NULL,beneficiary,order_id::text,cents,NULL,NULL FROM commission_debts WHERE tenant=${tenant}
 UNION ALL SELECT 'commission','offset',created_at,NULL,beneficiary,order_id||':'||id,cents,NULL,NULL FROM commission_offsets WHERE tenant=${tenant}
 UNION ALL SELECT 'payout',x.kind,x.at,x.staff,buyer,id::text,cents,NULL,NULL FROM withdrawals
 CROSS JOIN LATERAL (VALUES ('withdraw',created_at,buyer),('approve',approved_at,approved_by),
 ('reject',CASE WHEN state='rejected' THEN reviewed_at END,reviewer),('pay',paid_at,payer)) x(kind,at,staff) WHERE tenant=${tenant}
 UNION ALL SELECT 'refund','refund',finished_at,NULL,buyer,id::text,price,NULL,NULL FROM purchases WHERE tenant=${tenant} AND state='refunded'
 UNION ALL SELECT 'refund','reverse',r.created_at,r.actor,p.buyer,p.id::text,p.price,NULL,NULL FROM order_reversals r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id WHERE r.tenant=${tenant}
 UNION ALL SELECT 'refund','hold',created_at,actor,buyer,topup::text,cents,NULL,NULL FROM stripe_returns WHERE tenant=${tenant}
 UNION ALL SELECT 'refund',CASE WHEN state='succeeded' THEN 'returned' ELSE 'release' END,resolved_at,NULL,buyer,topup::text,cents,NULL,NULL FROM stripe_returns WHERE tenant=${tenant} AND resolved_at IS NOT NULL
 UNION ALL SELECT 'config','period',checked_at,actor,NULL,id::text,NULL,starts::text||' / '||ends::text||' · '||outcome,NULL FROM period_checks WHERE tenant=${tenant}
 UNION ALL SELECT 'payout','dispatch',submitted_at,actor,buyer,id::text,cents,NULL,NULL FROM payout_requests WHERE tenant=${tenant} AND submitted_at IS NOT NULL
 UNION ALL SELECT 'payout','dispatchFailed',resolved_at,NULL,buyer,id::text,cents,NULL,NULL FROM payout_requests WHERE tenant=${tenant} AND state='failed'
 UNION ALL SELECT 'config',kind,created_at,actor,NULL,id::text,NULL,area||coalesce(' · '||records,''),NULL FROM admin_access WHERE tenant=${tenant}
 UNION ALL SELECT 'config','tier',created_at,actor,NULL,level||':'||version,cents,bps||' bp',NULL FROM tier_configs WHERE tenant=${tenant}
 UNION ALL SELECT 'commission','upgrade',created_at,buyer,parent,request_id::text,cents,'L'||level,NULL FROM tier_upgrades WHERE tenant=${tenant}
 UNION ALL SELECT 'config','creditRate',created_at,actor,NULL,version::text,NULL,bps||' bp',NULL FROM credit_rates WHERE tenant=${tenant}
 UNION ALL SELECT 'config','rotate',created_at,actor,NULL,'card:'||version,NULL,'card',NULL FROM card_rotations WHERE tenant=${tenant}
 UNION ALL SELECT 'config','rotate',created_at,actor,NULL,scope||':'||version,NULL,scope,NULL FROM data_rotations WHERE tenant=${tenant}
 UNION ALL SELECT 'config','limit',changed_at,actor,NULL,version::text,review_cents,capacity||' / '||minutes,NULL FROM fulfillment_limits WHERE tenant=${tenant}
 UNION ALL SELECT 'config','budget',changed_at,actor,NULL,version::text,cents,NULL,NULL FROM upstream_budgets WHERE tenant=${tenant}
 UNION ALL SELECT 'stock','approve',approved_at,actor,order_id,order_id::text,NULL,NULL,NULL FROM fulfillment_approvals WHERE tenant=${tenant}
 UNION ALL SELECT 'refund','hold',created_at,actor,buyer,topup::text,cents,provider,NULL FROM channel_returns WHERE tenant=${tenant}
 UNION ALL SELECT 'refund',CASE WHEN state='succeeded' THEN 'returned' ELSE 'release' END,resolved_at,NULL,buyer,topup::text,cents,provider,NULL FROM channel_returns WHERE tenant=${tenant} AND resolved_at IS NOT NULL
 UNION ALL SELECT 'refund','hold',created_at,actor,buyer,topup::text,cents,network,NULL FROM usdt_returns WHERE tenant=${tenant}
 UNION ALL SELECT 'refund',CASE WHEN state='paid' THEN 'returned' ELSE 'release' END,resolved_at,NULL,buyer,topup::text,cents,network,NULL FROM usdt_returns WHERE tenant=${tenant} AND resolved_at IS NOT NULL
 UNION ALL SELECT 'alert','issues',checked_at,actor,NULL,id::text,NULL,channel||' · '||issues,NULL FROM statement_checks WHERE tenant=${tenant}
 UNION ALL SELECT 'alert','issues',checked_at,NULL,NULL,id::text,NULL,issues::text,samples FROM finance_alerts WHERE tenant=${tenant}
 ), ranked AS (
 SELECT *,lower(action)||':'||ref||':'||coalesce(target::text,'') AS k FROM records
 WHERE ts>=${input.from}::date::timestamp AT TIME ZONE 'UTC' AND ts<${input.to}::date::timestamp AT TIME ZONE 'UTC'
 AND (${input.group}='all' OR category=${input.group})
 AND (${input.action ?? ''}='' OR action=${input.action ?? ''})
 AND strpos(lower(concat_ws(' ',action,category,actor,target,ref,detail)),${input.q ?? ''})>0
 AND (case ${kind}
      when 'products' then category in ('catalog','stock')
      when 'orders' then category='refund' or action in ('approve','replace','settle')
      when 'withdrawals' then category='payout'
      when 'agents' then category in ('branch','commission','member') or action='resale'
      when 'payment-plugins' then category in ('refund','alert') or action='refundPolicy'
      when 'settings' then category='config'
      when 'upstreams' then action in ('budget','import')
      when 'cdks' then action in ('issueVoucher','redeemVoucher','revokeVoucher')
      else true end)
 AND (${id}::uuid IS NULL OR actor=${id} OR target=${id} OR split_part(ref,':',1)=${id}::uuid::text)
 )
 SELECT to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,k AS key,category,action,actor,target,ref,cents::text,detail,samples
 FROM ranked WHERE (${stamp}::timestamptz IS NULL OR (ts,k)<(${stamp}::timestamptz,${key}::text))
 ORDER BY ts DESC,k DESC LIMIT 101`);
  const items = rows.slice(0, 100).map(({ samples, ...row }) => ({ ...row, samples: sampleIds(samples) }));
  const last = items.at(-1);
  return { items, next: rows.length > 100 && last ? `${last.at}|${last.key}` : null };
}

export async function recordAccess(
  db: PostgresJsDatabase,
  actor: { tenant: string; buyer: string },
  area: string,
  count?: number
) {
  await db.execute(
    sql`insert into admin_access(tenant,actor,kind,area,records) values(${actor.tenant},${actor.buyer},${count === undefined ? 'read' : 'export'},${area},${count ?? null})`
  );
}
