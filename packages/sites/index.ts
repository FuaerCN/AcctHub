import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { inspect } from './batch.ts';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string };
export const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);

const activeHost = new AsyncLocalStorage<{ hostname: string; slug: string }>();
export function onDomain<T>(hostname: string, slug: string, run: () => T) {
  return activeHost.run({ hostname, slug }, run);
}
export function hosts() {
  const active = activeHost.getStore();
  if (active) return { [active.hostname]: active.slug, ...configuredHosts() };
  return configuredHosts();
}
function configuredHosts() {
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

// 仅从部署端白名单推导目标，不接受浏览器传入目标地址。
export function agentOrigin(slug: string) {
  const entries = hosts();
  const host = Object.keys(entries).find((name) => entries[name] === slug);
  return host ? `https://${host}` : null;
}

export async function storefront(db: Db, slug: string) {
  const [row] = await db.execute(sql`
 SELECT coalesce((SELECT presentation FROM storefront_preferences WHERE tenant=t.tenant),'{}'::jsonb) AS presentation,(select sections from shop_navigation where tenant=t.tenant) as sections,slug,brand,announcement,theme,seo_title AS "seoTitle",seo_description AS "seoDescription",paused,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('sku',sku,'kind',kind,'title',title,'price',price::text,
 'collector',collection_target(o.tenant,o.sku,o.price),'instant',o.instant,'available',saleable_stock(o.tenant,o.sku),'category',category,'tags',tags,'description',description,'cover',cover,'translations',o.translations,
 'family',family,'variant',variant,'priority',priority,'featured',featured,'serviceDays',service_days) ORDER BY featured DESC,priority,title,sku)
 FROM offers o WHERE o.tenant=t.tenant AND o.published AND o.price>=o.cost AND NOT o.restricted),'[]'::jsonb) AS offers
 FROM tenants t WHERE slug=${slug}`);
  return row;
}
export async function settings(db: Db, tenant: string) {
  const [row] = await db.execute<{
    brand: string;
    theme: string;
    seoTitle: string;
    seoDescription: string;
    announcement: string;
    slug: string;
    version: number;
  }>(
    sql`SELECT brand,announcement,theme,seo_title AS "seoTitle",seo_description AS "seoDescription",slug,site_version AS version FROM tenants WHERE tenant=${tenant}`
  );
  const offers =
    await db.execute(sql`SELECT sku,version,title,cover,description,category,tags,member_bps as "memberBps",family,variant,priority,featured,published FROM offers
 WHERE tenant=${tenant} ORDER BY featured DESC,priority,title,sku`);
  const history = await db.execute(
    sql`select before_change as snapshot, changed_at as changed from site_changes where tenant=${tenant} and sku is null order by changed_at desc limit 20`
  );
  const entries = hosts();
  const [navigation] = await db.execute(
    sql`select revision,sections from shop_navigation where tenant=${tenant}`
  );
  return {
    ...row,
    schedules: await db.execute(
      sql`select id,run_at as at,state,(command->>'published')::boolean as published,jsonb_array_length(command->'items') as quantity from listing_schedules where tenant=${tenant} order by (state='pending') desc,run_at desc limit 30`
    ),
    history,
    navigation: navigation ?? { revision: 0, sections: [] },
    domains: Object.keys(entries).filter((host) => entries[host] === row.slug),
    offers,
  };
}
const version = z.int().positive().max(2147483646);
export const changes = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('brand'),
    version,
    theme: z.enum(['indigo', 'jade', 'plum', 'copper']).optional(),
    seoTitle: z.string().trim().max(80).optional(),
    seoDescription: z.string().trim().max(200).optional(),
    brand: z.string().trim().max(80),
    announcement: z.string().trim().max(1200),
  }),
  z
    .strictObject({
      type: z.literal('product'),
      version,
      sku: z.uuid(),
      cover: z
        .union([
          z.literal(''),
          z
            .string()
            .max(5600)
            .regex(/^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$/)
            .refine((s) => {
              const b = Buffer.from(s.slice(23), 'base64');
              return (
                b.length >= 20 && b.toString('ascii', 8, 12) === 'WEBP' && b.readUInt32LE(4) === b.length - 8
              );
            }),
        ])
        .optional(),
      description: z.string().trim().max(2000),
      category: z
        .string()
        .trim()
        .max(50)
        .transform((v) =>
          v
            .split('/')
            .map((part) => part.trim())
            .join('/')
        )
        .refine((v) => !v || (v.split('/').length <= 4 && v.split('/').every(Boolean))),
      tags: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .max(24)
            .regex(/^[^,，]+$/u)
            .refine((value) => !value.includes('\0'))
        )
        .max(12)
        .refine((list) => new Set(list.map((v) => v.normalize('NFKC').toLowerCase())).size === list.length)
        .optional(),
      memberBps: z.int().min(0).max(10000),
      family: z.string().trim().max(60).optional(),
      variant: z.string().trim().max(50).optional(),
      priority: z.int().min(0).max(9999).optional(),
      featured: z.boolean().optional(),
      published: z.boolean(),
    })
    .refine(
      (data) =>
        (data.family === undefined) === (data.variant === undefined) &&
        Boolean(data.family) === Boolean(data.variant)
    ),
]);

export async function edit(db: Db, { tenant, buyer }: Actor, data: z.infer<typeof changes>) {
  return db
    .transaction(async (tx) => {
      const [before] = await tx.execute(
        data.type === 'brand'
          ? sql`SELECT brand,announcement,theme,seo_title AS "seoTitle",seo_description AS "seoDescription",site_version AS version FROM tenants WHERE tenant=${tenant} AND site_version=${data.version} FOR UPDATE`
          : sql`SELECT cover,description,category,tags,member_bps as "memberBps",family,variant,priority,featured,published,version FROM offers WHERE tenant=${tenant} AND sku=${data.sku} AND version=${data.version} FOR UPDATE`
      );
      if (!before) return false;
      if (data.type === 'product' && data.published && !before.published) {
        const status = await inspect(tx, tenant, {
          items: [{ sku: data.sku.toLowerCase(), version: data.version }],
          published: true,
        });
        if (!status || status.blocked) return false;
      }
      const [after] = await tx.execute(
        data.type === 'brand'
          ? sql`UPDATE tenants SET brand=${data.brand},announcement=${data.announcement},theme=coalesce(${data.theme ?? null},theme),seo_title=coalesce(${data.seoTitle ?? null},seo_title),seo_description=coalesce(${data.seoDescription ?? null},seo_description),site_version=site_version+1
       WHERE tenant=${tenant} RETURNING brand,announcement,theme,seo_title AS "seoTitle",seo_description AS "seoDescription",site_version AS version`
          : sql`UPDATE offers SET cover=coalesce(${data.cover ?? null},cover),description=${data.description},category=${data.category},tags=coalesce(${data.tags ? JSON.stringify(data.tags) : null}::jsonb,tags),member_bps=${data.memberBps},published=${data.published},
       family=coalesce(${data.family ?? null},family),variant=coalesce(${data.variant ?? null},variant),priority=coalesce(${data.priority ?? null},priority),featured=coalesce(${data.featured ?? null},featured),version=version+1
       WHERE tenant=${tenant} AND sku=${data.sku} RETURNING cover,description,category,tags,member_bps as "memberBps",family,variant,priority,featured,published,version`
      );
      await tx.execute(sql`INSERT INTO site_changes(tenant,actor,sku,before_change,after_change)
   VALUES (${tenant},${buyer},${data.type === 'product' ? data.sku : null},${JSON.stringify(before)}::jsonb,${JSON.stringify(after)}::jsonb)`);
      return true;
    })
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        error.cause instanceof Error &&
        'constraint_name' in error.cause &&
        error.cause.constraint_name === 'offer_variant'
      )
        return false;
      throw error;
    });
}
