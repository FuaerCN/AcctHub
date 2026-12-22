import { type SQL, sql } from 'drizzle-orm';

/** 转义 SQLite LIKE 模式中的反斜杠、百分号与下划线通配符 */
export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 构造带 ESCAPE '\' 的大小写不敏感子串匹配表达式 */
export function containsInsensitiveLike(column: SQL | unknown, keyword: string): SQL {
  const pat = `%${escapeSqlLikePattern(keyword.trim().toLowerCase())}%`;
  return sql`lower(${column}) LIKE ${pat} ESCAPE '\\'`;
}

/** 构造带 ESCAPE '\' 的原大小写子串匹配表达式 */
export function containsExactCaseLike(column: SQL | unknown, keyword: string): SQL {
  const pat = `%${escapeSqlLikePattern(keyword.trim())}%`;
  return sql`${column} LIKE ${pat} ESCAPE '\\'`;
}
