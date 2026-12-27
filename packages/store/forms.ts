import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type FormAnswers, type FormDefinition, formDefinition, validValue } from '../contracts/forms.ts';
import type { BuyCommand } from '../contracts/store.ts';
import { encrypt, withPlaintext } from '../keys/index.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';
import { activeKeys, cardKeys, formContext, lockCards, secret } from './keyring.ts';

// 仅在已有可见性约束的商品列表中展开，隐藏活动仍须先校验访问口令。
export const offerForm = sql`(select case when jsonb_array_length(f.fields)>0 then jsonb_build_object(
 'revision',f.revision,'days',f.days,'fields',f.fields) end
 from purchase_forms f where f.tenant=o.tenant and f.sku=o.sku order by f.revision desc limit 1)`;

export async function getForm(db: Db, tenant: string, sku: string, manage = false): Promise<FormDefinition> {
  const [row] =
    await db.execute(sql`select coalesce(f.revision,0) as revision,coalesce(f.days,7) as days,coalesce(f.fields,'[]'::jsonb) as fields
    from offers o left join lateral (select revision,days,fields from purchase_forms where tenant=o.tenant and sku=o.sku
    order by revision desc limit 1) f on true
    where o.tenant=${tenant} and o.sku=${sku} and (${manage} or (o.published and not o.restricted))`);
  if (!row) throw new Conflict('NOT_FOUND');
  return formDefinition.parse(row);
}

export async function setForm(db: Db, { tenant, buyer, role }: Actor, sku: string, input: FormDefinition) {
  if (role !== 'admin') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [item] = await tx.execute(
      sql`select 1 from offers where tenant=${tenant} and sku=${sku} for update`
    );
    if (!item) throw new Conflict('NOT_FOUND');
    const previous = await getForm(tx, tenant, sku, true);
    if (input.revision !== previous.revision) throw new Conflict('STALE');
    await tx.execute(sql`insert into purchase_forms(tenant,sku,actor,revision,fields,days)
      values(${tenant},${sku},${buyer},${previous.revision + 1},${JSON.stringify(input.fields)}::jsonb,${input.days})`);
  });
}

type Answer = {
  tenant: string;
  buyer: string;
  sku: string;
  request_id: string;
  revision: number;
  sealed: string;
  key_version: number;
};
function read(row: Answer) {
  using keys = cardKeys(row.key_version);
  return withPlaintext(secret(keys, row.key_version), formContext(row), row.sealed, (bytes) =>
    bytes.toString('utf8')
  );
}
// 活动和套餐子单使用独立的内部请求号，按已成交订单定位，禁止重试改写答案。
export async function replayForms(
  tx: Db,
  actor: Actor,
  orders: string[],
  input: { form: FormAnswers } | { forms: Record<string, FormAnswers> }
) {
  const rows = await tx.execute<{ sku: string; request_id: string }>(
    sql`select sku,request_id from purchases where tenant=${actor.tenant} and buyer=${actor.buyer} and id in (${sql.join(
      orders.map((id) => sql`${id}::uuid`),
      sql`,`
    )})`
  );
  if (!rows.length || rows.length !== orders.length) throw new Conflict('REQUEST_CHANGED');
  const bySku = 'form' in input ? { [rows[0].sku]: input.form } : input.forms;
  for (const [sku, form] of Object.entries(bySku)) {
    const row = rows.find((order) => order.sku === sku);
    if (!row) throw new Conflict('REQUEST_CHANGED');
    await captureForm(tx, actor, { sku, requestId: row.request_id, form }, true);
  }
}
// 首次预留和直接购买都在商品锁内捕获，只保存一次。重试可省略答案，不能改写原快照。
export async function captureForm(
  tx: Db,
  actor: Actor,
  input: Pick<BuyCommand, 'sku' | 'requestId' | 'form'>,
  replay: boolean
) {
  const { tenant, buyer } = actor;
  const { sku, requestId, form } = input;
  if (replay) {
    if (!form) return;
    const [existing] =
      await tx.execute<Answer>(sql`select tenant,buyer,sku,request_id,revision,sealed,key_version
      from purchase_answers where tenant=${tenant} and buyer=${buyer} and request_id=${requestId} and expires_at>clock_timestamp()`);
    if (
      !existing ||
      existing.sku !== sku ||
      existing.revision !== form.revision ||
      read(existing) !== JSON.stringify(form.values)
    )
      throw new Conflict('REQUEST_CHANGED');
    return;
  }
  const [current] = await tx.execute<FormDefinition>(
    sql`select revision,fields,days from purchase_forms where tenant=${tenant} and sku=${sku} order by revision desc limit 1`
  );
  if (!current?.fields.length) {
    if (form) throw new Conflict('STALE');
    return;
  }
  if (!form || form.revision !== current.revision) throw new Conflict('STALE');
  if (
    current.fields.length !== form.values.length ||
    current.fields.some((f, index) => !validValue(f, form.values[index]))
  )
    throw new Conflict('INVALID');
  await lockCards(tx, tenant);
  using keys = cardKeys();
  const { version } = await activeKeys(tx, tenant, keys);
  const context = formContext({ tenant, buyer, sku, request_id: requestId, revision: current.revision });
  const sealed = encrypt(secret(keys, version), context, JSON.stringify(form.values));
  await tx.execute(sql`insert into purchase_answers(tenant,buyer,request_id,sku,revision,sealed,key_version,expires_at)
    values(${tenant},${buyer},${requestId},${sku},${current.revision},${sealed},${version},clock_timestamp()+${current.days}::integer*interval '24 hours')`);
}

export async function orderAnswers(db: Db, { tenant, buyer, role }: Actor, orderId: string, reveal: boolean) {
  if (role !== 'admin') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<Answer & { fields: FormDefinition['fields']; expires_at: Date }>(sql`
      select a.tenant,a.buyer,a.sku,a.request_id,a.revision,a.sealed,a.key_version,a.expires_at,f.fields
      from purchases p join purchase_answers a using(tenant,buyer,request_id,sku)
      join purchase_forms f on f.tenant=a.tenant and f.sku=a.sku and f.revision=a.revision
      where p.tenant=${tenant} and p.id=${orderId} and p.state<>'refunded'
        and not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id)
        and a.expires_at>clock_timestamp() for share of a`);
    if (!row) return null;
    await tx.execute(sql`insert into purchase_answer_reads(tenant,order_id,actor,revealed)
      values(${tenant},${orderId},${buyer},${reveal})`);
    const answers: (string | string[])[] | undefined = reveal ? JSON.parse(read(row)) : undefined;
    return {
      revision: row.revision,
      expiresAt: row.expires_at,
      items: row.fields.map(({ label, kind }, i) => ({ label, kind, value: answers?.[i] ?? null })),
    };
  });
}
export async function purgeForms(db: Db) {
  await db.execute(sql`with due as (
    select a.tenant,a.buyer,a.request_id from purchase_answers a
    where a.expires_at<=statement_timestamp()
    or exists(select 1 from checkouts c where c.tenant=a.tenant and c.buyer=a.buyer and c.request_id=a.request_id and c.state in ('cancelled','expired'))
    or exists(select 1 from purchases p where p.tenant=a.tenant and p.buyer=a.buyer and p.request_id=a.request_id
      and (p.state='refunded' or exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id)))
    order by a.expires_at limit 100 for update of a skip locked)
    delete from purchase_answers a using due d where d.tenant=a.tenant and d.buyer=a.buyer and d.request_id=a.request_id`);
}
