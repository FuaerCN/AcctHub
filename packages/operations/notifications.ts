import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { enabled, notify } from '../mail/index.ts';
import { type Actor, Conflict } from '../store/index.ts';

const page = z.coerce.number().int().min(1).max(100000).default(1);
export const feedQuery = z.strictObject({ page, unread: z.enum(['0', '1']).default('0') });
export const watchQuery = z.strictObject({
  page,
  q: z
    .string()
    .trim()
    .max(100)
    .refine((v) => !v.includes('\0'))
    .default(''),
});
export const messageInput = z.strictObject({
  ids: z
    .array(
      z
        .string()
        .min(1)
        .max(128)
        .refine((v) => !v.includes('\0'))
    )
    .min(1)
    .max(20),
});
export const watchInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('cancel'), sku: z.uuid() }),
  z.strictObject({
    action: z.literal('watch'),
    sku: z.uuid(),
    lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']),
    target: z
      .string()
      .regex(/^[1-9]\d{0,18}$/)
      .pipe(z.string().refine((v) => BigInt(v) <= 9223372036854775807n)),
    mail: z.boolean(),
  }),
]);

// 普通通知从原事实读取，不复制消息正文、邮箱、卡密或密钥。到期提醒按截止期标识，续费后旧提醒自动退出。
function events({ tenant, buyer, role }: Actor) {
  return sql`
 select 'order:'||id||':'||state as id,state as kind,title,id as purchase,price::text as cents,
   coalesce(finished_at,created_at) as issued,null::timestamptz as expires
 from purchases where tenant=${tenant} and buyer=${buyer} and channel='store'
 union all
 select 'revoke:'||p.id,'revoked',p.title,p.id,p.price::text,r.created_at,null
 from order_reversals r join purchases p on (p.tenant,p.id)=(r.tenant,r.order_id)
 where p.tenant=${tenant} and p.buyer=${buyer} and p.channel='store'
 union all
 select 'service:'||p.id||':'||e.revision,'support',p.title,p.id,null,e.created_at,null
 from support_events e join purchases p on (p.tenant,p.id)=(e.tenant,e.order_id)
 where p.tenant=${tenant} and p.buyer=${buyer} and e.staff
 union all
 select 'expiry:'||p.id||':'||extract(epoch from s.expires_at),'expiry',p.title,p.id,null,
   s.expires_at-case when s.service_days=1 then interval '12 hours' else interval '24 hours' end,s.expires_at
 from seat_terms s join purchases p on (p.tenant,p.id)=(s.tenant,s.order_id)
 where p.tenant=${tenant} and p.buyer=${buyer} and s.expires_at>now() and s.expires_at<=now()+interval '24 hours'
 and (s.service_days>1 or s.expires_at<=now()+interval '12 hours')
 and not exists(select 1 from order_reversals r where (r.tenant,r.order_id)=(s.tenant,s.order_id))
 union all
 select 'stock:'||n.id,n.kind,o.title,null,n.cents::text,n.created_at,null
 from notifications n join offers o using(tenant,sku)
 where n.tenant=${tenant} and n.buyer=${buyer} and o.published and not o.restricted
 union all
 select 'payment:'||r.payment,'payment',c.title,case when p.state='applied' then c.order_id end,r.cents::text,r.created_at,null
 from checkout_refunds r join checkout_payments p on (p.tenant,p.buyer,p.request_id)=(r.tenant,r.buyer,r.payment)
 join checkouts c on (c.tenant,c.buyer,c.request_id)=(p.tenant,p.buyer,p.checkout_id)
 where r.tenant=${tenant} and r.buyer=${buyer} and r.destination is null
 union all
 select 'operator:'||id,topic,null,null,null,created_at,null from operator_notices
 where tenant=${tenant} and ${role === 'admin'}::boolean`;
}
export async function inbox(db: Db, actor: Actor, { page, unread }: z.infer<typeof feedQuery>) {
  const { tenant, buyer } = actor;
  const rows = await db.execute(sql`select e.*,r.message is not null as seen
 from (${events(actor)}) e left join notification_reads r on r.tenant=${tenant} and r.buyer=${buyer} and r.message=e.id
 where (${unread === '0'}::boolean or r.message is null) order by e.issued desc,e.id desc limit 21 offset ${(page - 1) * 20}`);
  return { items: rows.slice(0, 20), more: rows.length > 20 };
}
export async function markRead(db: Db, actor: Actor, ids: string[]) {
  const rows = await db.execute(sql`insert into notification_reads(tenant,buyer,message)
 select ${actor.tenant},${actor.buyer},id from (${events(actor)}) e
 where id in (${sql.join(
   ids.map((id) => sql`${id}`),
   sql`,`
 )}) order by id
 on conflict do nothing returning message`);
  return { count: rows.length };
}
export async function watches(db: Db, { tenant, buyer }: Actor, { page, q }: z.infer<typeof watchQuery>) {
  const rows = await db.execute(sql`select o.sku,o.title,saleable_stock(o.tenant,o.sku) as available,
 retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps)::text as price,
 p.target::text,p.mail,r.sku is not null as restock
 from offers o
 left join price_alerts p on (p.tenant,p.sku)=(o.tenant,o.sku) and p.buyer=${buyer}
 left join restock_alerts r on (r.tenant,r.sku)=(o.tenant,o.sku) and r.buyer=${buyer}
 where o.tenant=${tenant} and o.published and not o.restricted and o.price>=o.cost
 and (${q}::text='' or strpos(lower(o.title),lower(${q}))>0 or o.sku::text=lower(${q}))
 order by (p.sku is not null or r.sku is not null) desc,o.title,o.sku limit 21 offset ${(page - 1) * 20}`);
  return { items: rows.slice(0, 20), more: rows.length > 20, mail: enabled() };
}
export async function setWatch(db: Db, { tenant, buyer }: Actor, input: z.infer<typeof watchInput>) {
  if (input.action === 'cancel') {
    await db.execute(
      sql`delete from price_alerts where tenant=${tenant} and buyer=${buyer} and sku=${input.sku}`
    );
    return { ok: true };
  }
  if (input.mail && !enabled()) throw new Conflict('UNAVAILABLE');
  const rows = await db.execute(sql`insert into price_alerts(tenant,buyer,sku,target,lang,mail)
 select tenant,${buyer},sku,${input.target}::bigint,${input.lang},${input.mail} from offers
 where tenant=${tenant} and sku=${input.sku} and published and not restricted and price>=cost
 and retail_price(tenant,${buyer},price,cost,member_bps)>${input.target}::bigint for share
 on conflict(tenant,buyer,sku) do update set target=excluded.target,lang=excluded.lang,mail=excluded.mail returning sku`);
  if (!rows.length) throw new Conflict('STALE');
  return { ok: true };
}
export async function dispatchPrices(db: Db) {
  const sendMail = enabled();
  await db.transaction(async (tx) => {
    const price = sql`retail_price(o.tenant,p.buyer,o.price,o.cost,o.member_bps)`;
    const ready = await tx.execute<{
      tenant: string;
      buyer: string;
      sku: string;
      title: string;
      lang: string;
      price: string;
      mail: boolean;
    }>(sql`
     select p.tenant,p.buyer,p.sku,p.lang,p.mail,o.title,${price}::text as price
     from price_alerts p join offers o using(tenant,sku) join accounts a using(tenant,buyer) join tenants t using(tenant)
     where not t.paused and not a.suspended and o.published and not o.restricted and saleable_stock(o.tenant,o.sku)>0
      and o.price>=o.cost and ${price}<=p.target
     order by p.created_at,p.tenant,p.buyer,p.sku limit 8
     for update of p skip locked for share of o skip locked`);
    for (const row of ready) {
      if (row.mail && sendMail) await notify(tx, row, 'price', row.title, row.lang);
      await tx.execute(sql`insert into notifications(tenant,buyer,sku,kind,cents)
      values(${row.tenant},${row.buyer},${row.sku},'price',${row.price})`);
      await tx.execute(
        sql`delete from price_alerts where tenant=${row.tenant} and buyer=${row.buyer} and sku=${row.sku}`
      );
    }
  });
}
