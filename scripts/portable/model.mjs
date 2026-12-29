import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { inspect } from '../../packages/finance/reconcile.ts';
import { encrypt, withPlaintext } from '../../packages/keys/index.ts';
import { fingerprint, formContext, secret } from '../../packages/store/keyring.ts';

// 以外键顺序列出可迁移的经营事实。没有自动复制新表、连接配置、身份凭据或异步投递任务的路径。
export const tables = `tenants accounts offers
pause_log member_removals promotion_actions agent_grants agent_relations reseller_rates reseller_batches
guest_settings guest_products guest_receipts shop_navigation shop_articles catalog_changes site_changes locale_reviews
restock_alerts price_alerts notifications notification_reads
coupons bundles bundle_items bundle_sales group_sales pricing_rules pricing_sales
purchase_forms purchase_answers asset_rules asset_favorites purchases purchase_timeline asset_renewals asset_devices asset_downloads seat_terms
upstream_orders inventory_batches stock_cards stock_returns stock_access_events purchase_answer_reads
wallet_carts checkouts checkout_payments checkout_refunds gateway_merchants
stripe_merchants topups alipay_topups epay_topups usdt_topups stripe_returns channel_returns usdt_returns
fulfillment_limits fulfillment_reviews fulfillment_approvals delivery_holds
commission_plan partial_refunds order_reversals commission_offsets operator_refunds
referrals referral_rates credit_rates credit_plans tier_configs tier_upgrades
withdrawals payout_requests member_actions vouchers
support_events support_credits support_tickets support_messages customer_notes upstream_rescues
finance_alerts period_checks statement_checks processing_fees ledger_entries ledger_balances portable_ledger`.split(
  /\s+/
);

export function ensure(ok, message) {
  if (!ok) throw new Error(message);
}

export async function schema(tx) {
  const versions = await tx.execute(sql`select name,digest from schema_versions order by name`);
  const dir = new URL('../../packages/database/', import.meta.url);
  const names = (await readdir(dir)).filter((file) => /^\d{3}-[a-z-]+\.sql$/.test(file)).sort();
  ensure(versions.length === names.length, '请先执行完整数据库迁移');
  for (const [i, name] of names.entries()) {
    const ddl = (await readFile(new URL(name, dir), 'utf8')).replaceAll('\r\n', '\n');
    ensure(
      versions[i].name === name && versions[i].digest === createHash('sha256').update(ddl).digest('hex'),
      '数据库与本地迁移不匹配'
    );
  }
  return createHash('sha256')
    .update(JSON.stringify([...versions]))
    .digest('hex');
}

export async function checkShop(tx, tenant) {
  const [shop] = await tx.execute(sql`select paused from tenants where tenant=${tenant}`);
  ensure(shop?.paused, '店铺不存在或未暂停交易');
  const [unsettled] = await tx.execute(sql`
    select 1 from purchases where tenant=${tenant} and state='reserved'
    union all select 1 from listing_schedules where tenant=${tenant} and state='pending'
    union all select 1 from checkouts where tenant=${tenant} and state='pending'
    union all select 1 from checkout_payments where tenant=${tenant} and state='pending'
    union all select 1 from checkout_refunds where tenant=${tenant} and destination is null
    union all select 1 from partial_refunds where tenant=${tenant} and state='pending'
    union all select 1 from withdrawals where tenant=${tenant} and state in ('pending','approved')
    union all select 1 from payout_requests where tenant=${tenant} and resolved_at is null
    union all select 1 from upstream_orders where tenant=${tenant} and state in ('unknown','review')
    union all select 1 from upstream_rescues r join upstream_orders u using (tenant,request_id)
      where r.tenant=${tenant} and r.applied_at is null and u.state='imported'
    union all select 1 from group_sales where tenant=${tenant} and state='open'
    union all select 1 from shop_fees where (tenant=${tenant} or branch=${tenant}) and state='held'
    union all select 1 from ledger_balances where tenant=${tenant} and cents<>0 and split_part(account,':',1) in ('due_to','due_from')
    union all select 1 from shop_settlements where accepted is null and ${tenant}::uuid in (sender,recipient)
    union all select 1 from supply_steps where (state='held' or exists(select from supply_refunds r where r.step=supply_steps.id and r.approved is null)) and ${tenant}::uuid in (tenant,retailer,supplier,payer)
    union all select 1 from topups where tenant=${tenant} and state in ('unknown','pending')
    union all select 1 from alipay_topups where tenant=${tenant} and state in ('unknown','pending')
    union all select 1 from epay_topups where tenant=${tenant} and state='pending'
    union all select 1 from usdt_topups where tenant=${tenant} and state in ('open','review')
    union all select 1 from stripe_returns where tenant=${tenant} and resolved_at is null
    union all select 1 from channel_returns where tenant=${tenant} and resolved_at is null
    union all select 1 from usdt_returns where tenant=${tenant} and resolved_at is null
    limit 1`);
  ensure(!unsettled, '存在未结交易，请先完成原系统核对与资金处理');
  ensure(!(await inspect(tx, tenant)).count, '订单、凭证或余额核对失败');
  const [stock] = await tx.execute(sql`select 1 from offers o where tenant=${tenant} and kind='card'
    and available<>(select count(*) from sellable_cards c where c.tenant=o.tenant and c.sku=o.sku)
    limit 1`);
  ensure(!stock, '卡密数量与可售库存不一致');
}

export async function* assets(tx, tenant) {
  const refs = await tx.execute(sql`select distinct digest from asset_rules where tenant=${tenant}
    and digest is not null order by digest`);
  for (const row of refs) yield tenant + row.digest;
}

const projections = {
  accounts: sql`to_jsonb(t) || jsonb_build_object('password_hash',case when password_hash in ('guest','receipt') then password_hash else 'reset-required' end,'reseller_addresses','[]'::jsonb)`,
  purchases: sql`to_jsonb(t)-'procurement_branch'`,
  guest_receipts: sql`to_jsonb(t) || jsonb_build_object('digest',replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''),'passphrase',null)`,
  offers: sql`case when exists(select from consignment_offers where tenant=t.tenant and sku=t.sku)
    or exists(select from supply_agreements where retailer=t.tenant and sku=t.sku)
    then to_jsonb(t)||jsonb_build_object('published',false,'archived_at',now(),'available',0,'listing_state','draft','follows','[]'::jsonb)
    else to_jsonb(t) end`,
  checkouts: sql`to_jsonb(t) - 'supply_order' - 'source_address'`,
  seat_terms: sql`to_jsonb(t) - 'notice_id'`,
  stock_cards: sql`to_jsonb(t)||jsonb_build_object('id',id::text)`,
  alipay_topups: sql`to_jsonb(t) - 'qr'`,
  topups: sql`to_jsonb(t)||jsonb_build_object('session_id','retired-'||id)`,
  pricing_rules: sql`case when mode='secret' then to_jsonb(t)||jsonb_build_object('retired_at',now(),'token_digest',gen_random_uuid()) else to_jsonb(t) end`,
};
export function query(name, tenant) {
  ensure(tables.includes(name), '表未获授权');
  // 双方只移动自己的凭据，分店外键及原供货方成员关系均不保留。
  if (name === 'portable_ledger')
    return sql`select to_jsonb(x)::text doc from (
    select tenant,event,debit,credit,cents from portable_ledger where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from prepurchase_ledger where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from settlement_ledger where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from resale_offsets where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from withheld_fees where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from collection_ledger where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from partnership_ledger where tenant=${tenant}
    union all select tenant,event,debit,credit,cents from partial_ledger where tenant=${tenant} and split_part(event,':',1)='partial_fee'
    union all select f.tenant,v.kind||':'||f.id,v.debit,v.credit,f.cents
    from shop_fees f cross join lateral (values
     ('fee_hold','wallet:'||agent,'fee_pending:'||agent,true),
     ('fee_earned','fee_pending:'||agent,'fee_income',state in ('earned','reversed')),
     ('fee_released','fee_pending:'||agent,'wallet:'||agent,state='released'),
     ('fee_reversed','fee_income','wallet:'||agent,state='reversed')
    ) v(kind,debit,credit,applied) where f.tenant=${tenant} and not f.withheld and v.applied and f.cents>0
  ) x`;
  const extra =
    name === 'stock_cards'
      ? sql`and removed_at is null`
      : name === 'upstream_orders'
        ? sql`order by created_at,request_id`
        : sql.empty();
  return sql`select (${projections[name] ?? sql`to_jsonb(t)`})::text doc from ${sql.identifier(name)} t where t.tenant=${tenant} ${extra}`;
}

// 只解析需要重封的记录。其余金额、时间戳和编号以 PG 的 JSON 文本传递，避免 JS 数值精度丢失。
export function reseal(name, doc, keys, transport, version) {
  if (name !== 'stock_cards' && name !== 'purchase_answers') return doc;
  const row = JSON.parse(doc);
  const card = name === 'stock_cards';
  const aad = card ? `${row.tenant}:${row.sku}` : formContext(row);
  const from = version ? transport : secret(keys, row.key_version);
  const to = version ? secret(keys, version) : transport;
  withPlaintext(from, aad, row.sealed, (plain) => {
    if (card) {
      ensure(fingerprint(from, row.tenant, plain) === row.fingerprint, '卡密指纹不一致');
      row.fingerprint = fingerprint(to, row.tenant, plain);
    }
    row.sealed = encrypt(to, aad, plain);
    row.key_version = version ?? 0;
  });
  return JSON.stringify(row);
}
