import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { enabled, notify } from '../mail/index.ts';

type Actor = { tenant: string; buyer: string };
export const article = z
  .strictObject({
    id: z.uuid(),
    version: z.int().min(0).max(2147483646),
    kind: z.enum(['notice', 'help']),
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(8000),
    published: z.boolean(),
    popup: z.boolean().default(false),
    presentation: z
      .strictObject({
        category: z.string().trim().max(80).default(''),
        sort: z.int().min(-1000000).max(1000000).default(0),
        level: z.enum(['info', 'highlight', 'warning']).default('info'),
        audience: z.enum(['storefront', 'direct_downlines']).default('storefront'),
        pinned: z.boolean().default(false),
      })
      .optional(),
  })
  .refine((data) => !data.popup || data.kind === 'notice');
export async function articles(db: Db, scope: { slug: string } | { tenant: string }) {
  // 先取每篇的末版，再检查发布状态，避免下架后露出旧稿。
  const admin = 'tenant' in scope;
  const rows = await db.execute(sql`
 SELECT id,kind,title,body,version,published,popup,presentation,changed_at FROM (
 SELECT DISTINCT ON (id) id,kind,title,body,version,published,popup,presentation,changed_at
 FROM shop_articles WHERE tenant=${admin ? scope.tenant : sql`(SELECT tenant FROM tenants WHERE slug=${scope.slug})`}
 ORDER BY id,version DESC) latest
 WHERE (published AND coalesce(presentation->>'audience','storefront')='storefront') OR ${admin} ORDER BY changed_at DESC,id`);
  return rows.map(({ presentation, changed_at, ...row }) =>
    presentation ? { ...row, presentation, changed_at } : row
  );
}
export async function save(db: Db, a: Actor, input: z.infer<typeof article>) {
  const rows =
    await db.execute(sql`INSERT INTO shop_articles(tenant,id,version,actor,kind,title,body,published,popup,presentation)
 SELECT ${a.tenant},${input.id},${input.version + 1},${a.buyer},${input.kind},${input.title},${input.body},${input.published},${input.popup},coalesce(${input.presentation ? JSON.stringify(input.presentation) : null}::jsonb,(select presentation from shop_articles where tenant=${a.tenant} and id=${input.id} and version=${input.version}))
 WHERE ${input.version}::int=0 OR EXISTS (
 SELECT 1 FROM shop_articles WHERE tenant=${a.tenant} AND id=${input.id} AND version=${input.version})
 ON CONFLICT DO NOTHING RETURNING version`);
  return rows.length === 1;
}
export const preference = z.strictObject({
  sku: z.uuid(),
  subscribe: z.boolean(),
  lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']),
});
export async function alerts(db: Db, a: Actor) {
  const rows = await db.execute<{
    sku: string;
  }>(sql`SELECT sku FROM restock_alerts JOIN offers USING(tenant,sku)
 WHERE tenant=${a.tenant} AND buyer=${a.buyer} AND published AND NOT restricted`);
  return { enabled: true, items: rows.map((r) => r.sku) };
}
export async function subscribe(db: Db, a: Actor, input: z.infer<typeof preference>) {
  if (!input.subscribe) {
    await db.execute(
      sql`DELETE FROM restock_alerts WHERE tenant=${a.tenant} AND buyer=${a.buyer} AND sku=${input.sku}`
    );
    return true;
  }
  const rows = await db.execute(sql`INSERT INTO restock_alerts(tenant,buyer,sku,lang)
 SELECT tenant,${a.buyer},sku,${input.lang} FROM offers WHERE tenant=${a.tenant}
 AND sku=${input.sku} AND published AND NOT restricted AND saleable_stock(tenant,sku)=0 FOR SHARE
 ON CONFLICT (tenant,buyer,sku) DO UPDATE SET lang=excluded.lang RETURNING sku`);
  return rows.length === 1;
}
export async function dispatchRestock(db: Db) {
  const sendMail = enabled();
  await db.transaction(async (tx) => {
    const pending = await tx.execute<Actor & { sku: string; lang: string; title: string }>(sql`
 SELECT r.tenant,r.buyer,r.sku,r.lang,o.title FROM restock_alerts r
 JOIN offers o USING(tenant,sku) JOIN accounts a USING(tenant,buyer) JOIN tenants t USING(tenant)
 WHERE NOT a.suspended AND NOT t.paused AND saleable_stock(o.tenant,o.sku)>0 AND o.published AND NOT o.restricted
 ORDER BY r.created_at,r.tenant,r.buyer,r.sku LIMIT 8
 FOR UPDATE OF r SKIP LOCKED FOR SHARE OF o SKIP LOCKED`);
    // 站内记录与可选邮件在同一事务消费登记，外部投递重试沿用队列的幂等键。
    for (const row of pending) {
      if (sendMail && !(await notify(tx, row, 'restock', row.title, row.lang))) continue;
      await tx.execute(sql`INSERT INTO notifications(tenant,buyer,sku,kind)
        VALUES(${row.tenant},${row.buyer},${row.sku},'restock')`);
      await tx.execute(
        sql`DELETE FROM restock_alerts WHERE tenant=${row.tenant} AND buyer=${row.buyer} AND sku=${row.sku}`
      );
    }
  });
}
