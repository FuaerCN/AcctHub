import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

const revision = z.int().min(0).max(2147483646);
export const policyInput = z.strictObject({
  branch: z.uuid(),
  mode: z.enum(['first', 'material', 'auto', 'blocked']),
  version: revision,
});
export const decisionInput = z
  .strictObject({
    branch: z.uuid(),
    sku: z.uuid(),
    version: revision,
    approve: z.boolean(),
    note: z.string().trim().max(300),
  })
  .refine((v) => v.approve || !!v.note);
export const copyInput = z.strictObject({
  sku: z.uuid(),
  version: revision,
  title: z.string().trim().min(1).max(160),
});
function owner(a: Actor) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
}
export async function listings(db: Db, a: Actor) {
  owner(a);
  const { tenant } = a;
  const policies =
    await db.execute(sql`select b.branch,t.slug,coalesce(p.mode,'first') as mode,coalesce(p.version,0) as version
 from branches b join tenants t on t.tenant=b.branch left join listing_policies p on p.branch=b.branch
 where b.parent=${tenant} order by t.slug`);
  const pending =
    await db.execute(sql`select o.tenant as branch,t.slug,o.sku,o.title,o.cover,o.description,o.price::text,o.kind,
 o.category,o.family,o.variant,o.warranty_days as warranty,o.service_days as days,o.instant,o.listing_revision as version
 from branches b join offers o on o.tenant=b.branch join tenants t on t.tenant=b.branch
 where b.parent=${tenant} and o.listing_state='pending' and o.archived_at is null order by t.slug,o.title,o.sku`);
  const items = await db.execute(sql`select o.sku,o.title,o.version,o.published,o.listing_state as state,
 o.archived_at is not null as archived,case when o.listing_state='rejected' then
 (select d.note from listing_decisions d where d.branch=o.tenant and d.sku=o.sku order by d.revision desc limit 1)
 else null end as note from offers o where o.tenant=${tenant} order by o.archived_at nulls first,o.title,o.sku`);
  return { policies, pending, items };
}

export async function setListingPolicy(db: Db, a: Actor, r: z.infer<typeof policyInput>) {
  owner(a);
  return db.transaction(async (tx) => {
    // 店铺标识用于序列化策略修改与上架。父店只能处理直属分店。
    const [shop] = await tx.execute(
      sql`select branch from branches where parent=${a.tenant} and branch=${r.branch}`
    );
    if (!shop) throw new Conflict('FORBIDDEN');
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('listing:'||${r.branch}::uuid::text,0))`
    );
    const [old] = await tx.execute<{ version: number }>(
      sql`select version from listing_policies where tenant=${a.tenant} and branch=${r.branch}`
    );
    if ((old?.version ?? 0) !== r.version) throw new Conflict('STALE');
    await tx.execute(sql`insert into listing_policies(tenant,branch,actor,mode,version) values(${a.tenant},${r.branch},${a.buyer},${r.mode},${r.version + 1})
 on conflict(branch) do update set actor=excluded.actor,mode=excluded.mode,version=excluded.version`);
    if (r.mode === 'blocked') {
      // 编辑先锁商品再取策略共享锁，这里反向取锁不能等待。冲突时回滚策略并提示重试。
      try {
        await tx.execute(sql`select count(*) from (select sku from offers where tenant=${r.branch}
          and (published or listing_state='pending') for update nowait) as locked`);
      } catch (error) {
        if (
          error instanceof Error &&
          error.cause instanceof Error &&
          'code' in error.cause &&
          error.cause.code === '55P03'
        )
          throw new Conflict('CONFLICT');
        throw error;
      }
      await tx.execute(sql`update offers set published=false,version=version+1
 where tenant=${r.branch} and (published or listing_state='pending')`);
    }
    return { ok: true };
  });
}
export async function decideListing(db: Db, a: Actor, r: z.infer<typeof decisionInput>) {
  owner(a);
  if (!r.approve && !r.note.trim()) throw new Conflict('INVALID');
  return db.transaction(async (tx) => {
    const [shop] = await tx.execute(
      sql`select branch from branches where parent=${a.tenant} and branch=${r.branch}`
    );
    if (!shop) throw new Conflict('FORBIDDEN');
    const [item] =
      await tx.execute(sql`select sku,title,price::text,kind,category,tags,cover,description,family,variant,warranty_days,service_days,instant,translations,member_bps,restricted
 from offers where tenant=${r.branch} and sku=${r.sku} and listing_revision=${r.version}
 and listing_state='pending' and archived_at is null for update`);
    if (!item) throw new Conflict('STALE');
    await tx.execute(sql`insert into listing_decisions(tenant,branch,sku,revision,actor,approved,note,snapshot)
 values(${a.tenant},${r.branch},${r.sku},${r.version},${a.buyer},${r.approve},${r.note},${JSON.stringify(item)}::jsonb)`);
    const [saved] = await tx.execute<{
      published: boolean;
    }>(sql`update offers set listing_state=${r.approve ? 'approved' : 'rejected'},
 published=${r.approve},version=version+1 where tenant=${r.branch} and sku=${r.sku} returning published`);
    if (saved.published !== r.approve) throw new Conflict('FORBIDDEN');
    return { ok: true };
  });
}
export async function copyListing(db: Db, a: Actor, r: z.infer<typeof copyInput>) {
  owner(a);
  return db.transaction(async (tx) => {
    // 仅白名单配置进入新草稿。库存、来源绑定、下载权限、翻译及规格唯一键不继承。
    const [copy] = await tx.execute<{
      sku: string;
    }>(sql`insert into offers(tenant,sku,title,price,cost,kind,available,published,
 cover,description,category,tags,warranty_days,service_days,instant,reorder_at,member_bps,priority,restricted)
 select tenant,gen_random_uuid(),${r.title},price,cost,kind,0,false,cover,description,category,tags,warranty_days,
 service_days,instant,reorder_at,member_bps,priority,restricted
 from offers where tenant=${a.tenant} and sku=${r.sku} and version=${r.version} for share returning sku`);
    if (!copy) throw new Conflict('STALE');
    await tx.execute(sql`insert into catalog_changes(id,tenant,actor,sku,before_change,after_change)
 values(gen_random_uuid(),${a.tenant},${a.buyer},${copy.sku},null,jsonb_build_object('copiedFrom',${r.sku}::uuid,'available',0,'published',false))`);
    return copy;
  });
}
