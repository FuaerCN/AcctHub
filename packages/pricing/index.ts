import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { FormAnswers } from '../contracts/forms.ts';
import { offerForm, replayForms } from '../store/forms.ts';
import { type Actor, buy, Conflict, finish } from '../store/index.ts';

type Premiums = Record<string, { label: string; extra: string }>;
type Tier = { quantity: number; price: string };
type RuleInput = { sku: string; version: number } & (
  | { mode: 'ordinary' | 'secret' }
  | { mode: 'pick'; premiums?: Premiums }
  | { mode: 'flash'; starts: string; ends: string; quota: number; price: string }
  | { mode: 'bulk'; tiers: Tier[] }
);
const digest = (pass: string) => createHash('sha256').update(pass).digest('hex');

export function configure(db: Db, { tenant, buyer, role }: Actor, input: RuleInput) {
  if (role !== 'admin') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [o] = await tx.execute<{
      version: number;
      price: string;
      cost: string;
      kind: string;
      published: boolean;
      available: number;
    }>(sql`
 select version,price::text,cost::text,kind,published,available from offers where tenant=${tenant} and sku=${input.sku} for update`);
    if (!o || o.version !== input.version) throw new Conflict('STALE');
    if (
      (
        await tx.execute(
          sql`select 1 from group_sales where tenant=${tenant} and sku=${input.sku} and state='open'`
        )
      ).length
    )
      throw new Conflict('CONFLICT');
    const valid = (n: string) => BigInt(n) >= BigInt(o.cost) && BigInt(n) < BigInt(o.price);
    const flash = input.mode === 'flash' ? input : null;
    if (
      flash &&
      (!valid(flash.price) ||
        flash.quota > o.available ||
        Date.parse(flash.starts) >= Date.parse(flash.ends) ||
        Date.parse(flash.ends) <= Date.now())
    )
      throw new Conflict('INVALID');
    const tiers = input.mode === 'bulk' ? input.tiers : null;
    if (
      tiers?.some(
        (tier, i) =>
          !valid(tier.price) ||
          (i > 0 &&
            (tier.quantity <= tiers[i - 1].quantity || BigInt(tier.price) >= BigInt(tiers[i - 1].price)))
      )
    )
      throw new Conflict('INVALID');
    if (input.mode === 'pick' && o.kind !== 'card') throw new Conflict('INVALID');
    const premiums = input.mode === 'pick' ? (input.premiums ?? {}) : {};
    const ids = Object.keys(premiums);
    if (ids.length) {
      const available = await tx.execute(
        sql`select id from sellable_cards where tenant=${tenant} and sku=${input.sku} and id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`,`
        )})`
      );
      if (available.length !== ids.length) throw new Conflict('STALE');
    }
    // 切换私密商品必须先下架，避免口令失效时自动公开。
    const [previous] = await tx.execute<{ mode: string }>(
      sql`update pricing_rules set retired_at=clock_timestamp() where tenant=${tenant} and sku=${input.sku} and retired_at is null returning mode`
    );
    if (o.published && (input.mode === 'secret' || previous?.mode === 'secret'))
      throw new Conflict('CONFLICT');
    await tx.execute(
      sql`update offers set restricted=${input.mode !== 'ordinary'},version=version+1 where tenant=${tenant} and sku=${input.sku}`
    );
    if (input.mode === 'ordinary') return { ok: true };
    const pass = input.mode === 'secret' ? randomBytes(24).toString('hex') : undefined;
    const [rule] = await tx.execute<{
      id: string;
    }>(sql`insert into pricing_rules(tenant,sku,mode,owner_id,starts,ends,quota,flash_price,tiers,token_digest,premiums)
 values(${tenant},${input.sku},${input.mode},${buyer},${flash?.starts ?? null},${flash?.ends ?? null},${flash?.quota ?? null},${flash?.price ?? null},${tiers ? JSON.stringify(tiers) : null}::jsonb,${pass ? digest(pass) : null},${JSON.stringify(premiums)}::jsonb) returning id`);
    return { id: rule.id, pass };
  });
}

export async function rules(db: Db, { tenant, buyer, role }: Actor, pass?: string) {
  const scope = pass
    ? sql`r.token_digest=${digest(pass)} and o.published`
    : role === 'admin'
      ? sql`true`
      : sql`o.published and r.mode<>'secret'`;
  const rows = await db.execute(sql`
 select ${offerForm} as form,r.id,r.sku,r.mode,r.premiums,r.starts,r.ends,r.flash_price::text as "flashPrice",r.tiers,o.title,o.price::text,o.available,
 case when r.mode='flash' then r.quota-(select count(*)::int from pricing_sales s where s.tenant=r.tenant and s.rule_id=r.id) end as remaining,
 exists(select 1 from pricing_sales s where s.tenant=r.tenant and s.rule_id=r.id and s.buyer=${buyer}) as bought,
 case when r.mode='pick' then array(select c.id::text from sellable_cards c where c.tenant=o.tenant and c.sku=o.sku
 order by c.expires_at nulls last,c.id limit 100) end as choices
 from pricing_rules r join offers o using(tenant,sku)
 where r.tenant=${tenant} and r.retired_at is null and o.restricted and ${scope}
 order by r.created_at desc`);
  if (pass && !rows.length) throw new Conflict('UNAVAILABLE');
  return { items: rows };
}

type Checkout = {
  form?: FormAnswers;
  rule: string;
  requestId: string;
  quantity: number;
  expectedCents: string;
  pass?: string;
  selection?: string;
};
export function checkout(db: Db, actor: Actor, input: Checkout) {
  const { tenant, buyer } = actor;
  if (actor.role !== 'member' && actor.role !== 'agent') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const lock = JSON.stringify(['pricing', tenant, buyer, input.requestId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`);
    const [prior] = await tx.execute<{
      rule_id: string;
      quantity: number;
      selection: string | null;
      total: string;
      orders: string[];
    }>(
      sql`select rule_id,quantity,selection::text,total::text,orders from pricing_sales where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId}`
    );
    if (prior) {
      if (
        prior.rule_id !== input.rule ||
        prior.quantity !== input.quantity ||
        prior.total !== input.expectedCents ||
        prior.selection !== (input.selection ?? null)
      )
        throw new Conflict('REQUEST_CHANGED');
      if (input.form) await replayForms(tx, actor, prior.orders.slice(0, 1), { form: input.form });
      return { orders: prior.orders, total: prior.total };
    }
    // 与后台调整一致，先锁商品再复核规则版本。领取结果与限额记录同事务提交。
    const [row] = await tx.execute<{
      mode: 'flash' | 'bulk' | 'pick' | 'secret';
      price: string;
      available: number;
      tiers: Tier[];
      quota: number;
      flash_price: string;
      premiums: Premiums;
    }>(sql`
 select r.mode,r.premiums,o.price::text,o.available,r.tiers,r.quota,r.flash_price::text
 from pricing_rules r join offers o using(tenant,sku) where r.tenant=${tenant} and r.id=${input.rule}
 and o.published and o.restricted and r.retired_at is null and r.token_digest is not distinct from ${input.pass ? digest(input.pass) : null}
 for update of o`);
    if (!row) throw new Conflict('UNAVAILABLE');
    const [current] = await tx.execute<{ sku: string; live: boolean }>(
      sql`select sku,(mode<>'flash' or (starts<=clock_timestamp() and ends>clock_timestamp())) as live
 from pricing_rules where tenant=${tenant} and id=${input.rule} and retired_at is null`
    );
    if (!current) throw new Conflict('STALE');
    if (!current.live) throw new Conflict('UNAVAILABLE');
    if ((row.mode === 'pick') !== Boolean(input.selection) || (row.mode !== 'bulk' && input.quantity !== 1))
      throw new Conflict('INVALID');
    if (row.available < input.quantity) throw new Conflict('SOLD_OUT');
    const extra = input.selection ? (row.premiums[input.selection]?.extra ?? '0') : '0';
    let unit = String(BigInt(row.price) + BigInt(extra));
    if (row.mode === 'bulk')
      unit = row.tiers.filter((t) => t.quantity <= input.quantity).at(-1)?.price ?? row.price;
    if (row.mode === 'flash') {
      const [stat] = await tx.execute<{ sold: number; mine: boolean }>(
        sql`select count(*)::int as sold,bool_or(buyer=${buyer}) as mine from pricing_sales where tenant=${tenant} and rule_id=${input.rule}`
      );
      if (stat.mine || stat.sold >= row.quota) throw new Conflict('UNAVAILABLE');
      unit = row.flash_price;
    }
    const total = String(BigInt(unit) * BigInt(input.quantity));
    if (total !== input.expectedCents) throw new Conflict('PRICE_CHANGED');
    if (
      input.selection &&
      !(
        await tx.execute(
          sql`select 1 from sellable_cards where tenant=${tenant} and sku=${current.sku} and id=${input.selection}`
        )
      ).length
    )
      throw new Conflict('SOLD_OUT');
    const ids: string[] = [];
    for (let i = 0; i < input.quantity; i++) {
      const order = await buy(
        tx,
        actor,
        { sku: current.sku, form: input.form, requestId: randomUUID(), expectedCents: unit },
        'store',
        undefined,
        undefined,
        { mode: row.mode, price: unit, selection: input.selection, extra }
      );
      ids.push(order.id);
    }
    for (const id of ids)
      if (!(await finish(tx, actor, id, 'claimed'))) throw new Error('专属商品交付未完成');
    const done =
      await tx.execute(sql`insert into pricing_sales(tenant,buyer,request_id,rule_id,quantity,total,selection,orders)
 select ${tenant},${buyer},${input.requestId},id,${input.quantity},${total},${input.selection ?? null},array[${sql.join(
   ids.map((id) => sql`${id}::uuid`),
   sql`,`
 )}]
 from pricing_rules where tenant=${tenant} and id=${input.rule} and (mode<>'flash' or (starts<=clock_timestamp() and ends>clock_timestamp())) returning request_id`);
    if (!done.length) throw new Conflict('UNAVAILABLE');
    return { orders: ids, total };
  });
}
