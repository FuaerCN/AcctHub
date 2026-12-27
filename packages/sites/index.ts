import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string };
export const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);

function hosts() {
  try {
    return z
      .record(
        z.hostname().refine((host) => host === host.toLowerCase() && !host.endsWith('.')),
        slugSchema
      )
      .parse(JSON.parse(process.env.SITE_HOSTS || '{}'));
  } catch {
    throw new Error('域名白名单配置无效');
  }
}

// 仅识别请求本身的完整主机名，不解析转发头或用户提交的主机名。
export function mappedSlug(url: string) {
  const name = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  const entries = hosts();
  return Object.hasOwn(entries, name) ? entries[name] : null;
}

export async function storefront(db: Db, slug: string) {
  const [row] = await db.execute(sql`
 SELECT slug,brand,announcement,paused,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('sku',sku,'kind',kind,'title',title,'price',price::text,
 'available',available,'category',category,'description',description,'translations',o.translations) ORDER BY title,sku)
 FROM offers o WHERE o.tenant=t.tenant AND o.published AND NOT o.restricted),'[]'::jsonb) AS offers
 FROM tenants t WHERE slug=${slug}`);
  return row;
}
export async function settings(db: Db, tenant: string) {
  const [row] = await db.execute<{ brand: string; announcement: string; slug: string; version: number }>(
    sql`SELECT brand,announcement,slug,site_version AS version FROM tenants WHERE tenant=${tenant}`
  );
  const offers = await db.execute(sql`SELECT sku,version,title,description,category,published FROM offers
 WHERE tenant=${tenant} ORDER BY title,sku`);
  const entries = hosts();
  return { ...row, domains: Object.keys(entries).filter((host) => entries[host] === row.slug), offers };
}
const version = z.int().positive().max(2147483646);
export const changes = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('brand'),
    version,
    brand: z.string().trim().max(80),
    announcement: z.string().trim().max(1200),
  }),
  z.strictObject({
    type: z.literal('product'),
    version,
    sku: z.uuid(),
    description: z.string().trim().max(2000),
    category: z.string().trim().max(50),
    published: z.boolean(),
  }),
]);

export async function edit(db: Db, { tenant, buyer }: Actor, data: z.infer<typeof changes>) {
  return db.transaction(async (tx) => {
    const [before] = await tx.execute(
      data.type === 'brand'
        ? sql`SELECT brand,announcement,site_version AS version FROM tenants WHERE tenant=${tenant} AND site_version=${data.version} FOR UPDATE`
        : sql`SELECT description,category,published,version FROM offers WHERE tenant=${tenant} AND sku=${data.sku} AND version=${data.version} FOR UPDATE`
    );
    if (!before) return false;
    const [after] = await tx.execute(
      data.type === 'brand'
        ? sql`UPDATE tenants SET brand=${data.brand},announcement=${data.announcement},site_version=site_version+1
       WHERE tenant=${tenant} RETURNING brand,announcement,site_version AS version`
        : sql`UPDATE offers SET description=${data.description},category=${data.category},published=${data.published},version=version+1
       WHERE tenant=${tenant} AND sku=${data.sku} RETURNING description,category,published,version`
    );
    await tx.execute(sql`INSERT INTO site_changes(tenant,actor,sku,before_change,after_change)
   VALUES (${tenant},${buyer},${data.type === 'product' ? data.sku : null},${JSON.stringify(before)}::jsonb,${JSON.stringify(after)}::jsonb)`);
    return true;
  });
}
