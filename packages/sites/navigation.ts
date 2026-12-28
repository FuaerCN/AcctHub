import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Navigation } from '../contracts/navigation.ts';
export async function arrange(
  db: Db,
  actor: { tenant: string; buyer: string },
  revision: number,
  sections: Navigation
) {
  return db.transaction(async (tx) => {
    const { tenant, buyer } = actor;
    // 与商品的新增、转类、删除串行，禁止移除非空分类。
    await tx.execute(sql`select tenant from tenants where tenant=${tenant} for update`);
    const [old] = await tx.execute<{ revision: number; sections: Navigation }>(
      sql`select revision,sections from shop_navigation where tenant=${tenant}`
    );
    if ((old?.revision ?? 0) !== revision) return false;
    const paths = new Set(sections.flatMap((g) => g.categories.map((c) => c.source)));
    const used = await tx.execute<{ category: string }>(
      sql`select distinct category from offers where tenant=${tenant} and archived_at is null`
    );
    if (used.some((x) => !paths.has(x.category))) return false;
    const [saved] = await tx.execute(sql`insert into shop_navigation(tenant,actor,revision,sections)
 values(${tenant},${buyer},${revision + 1},${JSON.stringify(sections)}::jsonb)
 on conflict(tenant) do update set actor=excluded.actor,revision=excluded.revision,sections=excluded.sections,changed_at=clock_timestamp()
 where shop_navigation.revision=${revision} returning revision`);
    return !!saved;
  });
}
