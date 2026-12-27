import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string };
const locale = z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']);
const text = (limit: number) =>
  z
    .string()
    .trim()
    .max(limit)
    .refine((value) => !value.includes('\0'));
export const copy = z.strictObject({
  title: text(120).refine(Boolean),
  category: text(50),
  description: text(2000),
});
const target = z.strictObject({ sku: z.uuid(), revision: z.uuid(), locale });
export const approval = target.extend({ confirmed: z.literal(true), translation: copy.nullable() });
export const request = target.extend({ task: z.enum(['translate', 'polish']) });

const config = z.strictObject({
  url: z.url().refine((value) => {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash;
  }),
  key: z.string().trim().min(1),
  model: z.string().trim().min(1).max(120),
});
function gateway(slug: string) {
  try {
    const parsed = JSON.parse(process.env.LOCALE_AI || '{}');
    return Object.hasOwn(parsed, slug) ? config.parse(parsed[slug]) : null;
  } catch {
    return null;
  }
}
type Text = z.infer<typeof copy>;
type Source = Text & {
  slug: string;
  revision: string;
  translations: Partial<Record<z.infer<typeof locale>, Text>>;
};
async function read(db: Db, tenant: string, sku: string, lock = false) {
  const [row] = await db.execute<Source>(sql`
 select slug,title,category,description,translations,locale_revision as revision
 from offers join tenants using(tenant) where tenant=${tenant} and sku=${sku}
 ${lock ? sql`for update of offers` : sql``}`);
  return row;
}
function original({ title, category, description }: Source) {
  return { title, category, description };
}
export async function view(db: Db, tenant: string, sku: string) {
  const row = await read(db, tenant, sku);
  if (!row) return null;
  return {
    revision: row.revision,
    source: original(row),
    translations: row.translations,
    ai: Boolean(gateway(row.slug)),
  };
}
export function review(db: Db, { tenant, buyer }: Actor, input: z.infer<typeof approval>) {
  return db.transaction(async (tx) => {
    const { sku, locale, revision, translation } = input;
    const row = await read(tx, tenant, sku, true);
    if (!row || row.revision !== revision) return false;
    const previous = row.translations[locale] ?? null;
    if (translation) row.translations[locale] = translation;
    else delete row.translations[locale];
    await tx.execute(
      sql`update offers set translations=${JSON.stringify(row.translations)}::jsonb where tenant=${tenant} and sku=${sku}`
    );
    await tx.execute(sql`insert into locale_reviews(tenant,sku,actor,locale,source,previous,approved) values
 (${tenant},${sku},${buyer},${locale},${JSON.stringify(original(row))}::jsonb,
 ${previous ? JSON.stringify(previous) : null}::jsonb,${translation ? JSON.stringify(translation) : null}::jsonb)`);
    return true;
  });
}

// 只传商品原文与任务参数，不发送租户、客户、库存、价格或卡密。
export async function draft(db: Db, tenant: string, input: z.infer<typeof request>) {
  const row = await read(db, tenant, input.sku);
  if (!row || row.revision !== input.revision) return 'STALE';
  const settings = gateway(row.slug);
  if (!settings) return 'UNAVAILABLE';
  try {
    const response = await fetch(settings.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.key}` },
      body: JSON.stringify({
        model: settings.model,
        task: input.task,
        locale: input.locale,
        source: original(row),
      }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return 'UNAVAILABLE';
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0,
      body = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 32768) {
        await reader.cancel();
        return 'UNAVAILABLE';
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    const translation = copy.parse(JSON.parse(body + decoder.decode()));
    if ((await read(db, tenant, input.sku))?.revision !== input.revision) return 'STALE';
    return { translation };
  } catch {
    return 'UNAVAILABLE';
  }
}
