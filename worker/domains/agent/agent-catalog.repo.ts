import { buildWarrantySummaryTemplate, normalizeWarrantyType } from '@shared/index';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { categories, orders, productCards, products } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

/** 读取分站私有商品列表、可用卡密计数与可用分类。 */
export async function listAgentPrivateProductsRepo(db: AppDatabase, agentId: number) {
  const [rows, cardCounts, categoryRows] = await Promise.all([
    db
      .select()
      .from(products)
      .where(and(eq(products.ownerAgentId, agentId), eq(products.productSource, 'tenant_private')))
      .orderBy(desc(products.id)),
    db
      .select({
        productId: productCards.productId,
        available: sql<number>`count(*)`,
      })
      .from(productCards)
      .where(and(eq(productCards.ownerAgentId, agentId), eq(productCards.status, 'available')))
      .groupBy(productCards.productId),
    db
      .select({ id: categories.id, name: categories.name, ownerAgentId: categories.ownerAgentId })
      .from(categories)
      .where(and(eq(categories.isActive, 1), inArray(categories.ownerAgentId, [agentId, 0])))
      .orderBy(desc(categories.ownerAgentId), asc(categories.sortOrder), asc(categories.id)),
  ]);
  return { rows, cardCounts, categoryRows };
}

/** 读取默认首选商品分类 ID（优先分站自有分类，回退主站分类）。 */
export async function findDefaultCategoryForAgentRepo(db: AppDatabase, agentId: number): Promise<number> {
  const [firstCat] = await db
    .select({ id: categories.id })
    .from(categories)
    .where(and(eq(categories.isActive, 1), inArray(categories.ownerAgentId, [agentId, 0])))
    .orderBy(desc(categories.ownerAgentId), asc(categories.sortOrder), asc(categories.id))
    .limit(1);
  return firstCat?.id ?? 1;
}

/** 创建分站自有私有商品。 */
export async function insertAgentPrivateProductRepo(db: AppDatabase, values: typeof products.$inferInsert) {
  const [inserted] = await db
    .insert(products)
    .values(values)
    .returning({ id: products.id, slug: products.slug });
  return inserted;
}

/** 更新分站自有私有商品，自动刷新 updatedAt。 */
export async function updateAgentPrivateProductRepo(
  db: AppDatabase,
  agentId: number,
  productId: number,
  patch: Partial<Omit<typeof products.$inferInsert, 'updatedAt'>>
): Promise<boolean> {
  const updated = await db
    .update(products)
    .set({ ...patch, updatedAt: sql`datetime('now')` })
    .where(
      and(
        eq(products.id, productId),
        eq(products.ownerAgentId, agentId),
        eq(products.productSource, 'tenant_private')
      )
    )
    .returning({ id: products.id });
  return updated.length > 0;
}

/** 原子删除分站私有商品：先固化历史订单质保快照，再同批删除商品与 available 自有卡密。 */
export async function deleteAgentPrivateProductRepo(
  db: AppDatabase,
  agentId: number,
  productId: number
): Promise<boolean> {
  const [prod] = await db
    .select({
      id: products.id,
      warrantyType: products.warrantyType,
      warrantyDays: products.warrantyDays,
      warrantySummary: products.warrantySummary,
    })
    .from(products)
    .where(
      and(
        eq(products.id, productId),
        eq(products.ownerAgentId, agentId),
        eq(products.productSource, 'tenant_private')
      )
    )
    .limit(1);
  if (!prod) return false;

  const snapType = normalizeWarrantyType(prod.warrantyType);
  const snapDays = Math.max(0, Math.floor(Number(prod.warrantyDays ?? (snapType === 'none' ? 0 : 30))));
  const snapSummary = (prod.warrantySummary || '').trim() || buildWarrantySummaryTemplate(snapType, snapDays);

  await db.batch([
    db
      .update(orders)
      .set({
        warrantyType: snapType,
        warrantyDays: snapDays,
        warrantySummary: snapSummary,
      })
      .where(
        and(
          eq(orders.productId, productId),
          eq(orders.productOwnerAgentId, agentId),
          or(eq(orders.warrantyType, ''), sql`${orders.warrantyType} IS NULL`)
        )
      ),
    db
      .delete(products)
      .where(
        and(
          eq(products.id, productId),
          eq(products.ownerAgentId, agentId),
          eq(products.productSource, 'tenant_private')
        )
      ),
    db
      .delete(productCards)
      .where(
        and(
          eq(productCards.productId, productId),
          eq(productCards.ownerAgentId, agentId),
          eq(productCards.status, 'available')
        )
      ),
  ]);
  return true;
}

/** 校验分站私有商品归属是否存在。 */
export async function hasOwnedPrivateProductRepo(
  db: AppDatabase,
  agentId: number,
  productId: number
): Promise<boolean> {
  const rows = await db
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.id, productId),
        eq(products.ownerAgentId, agentId),
        eq(products.productSource, 'tenant_private')
      )
    )
    .limit(1);
  return Boolean(rows[0]);
}

/** 列出指定私有商品的自有卡密（最多 200 条）。 */
export async function listAgentPrivateCardsRepo(db: AppDatabase, agentId: number, productId: number) {
  return db
    .select()
    .from(productCards)
    .where(and(eq(productCards.productId, productId), eq(productCards.ownerAgentId, agentId)))
    .orderBy(desc(productCards.id))
    .limit(200);
}

/** 读取私有商品已有卡密密文用于去重。 */
export async function listAgentPrivateCardSecretsRepo(db: AppDatabase, agentId: number, productId: number) {
  return db
    .select({ cardContent: productCards.cardContent })
    .from(productCards)
    .where(and(eq(productCards.productId, productId), eq(productCards.ownerAgentId, agentId)));
}

/** 批量写入私有商品自有卡密。 */
export async function insertAgentPrivateCardsBatchRepo(
  db: AppDatabase,
  rows: Array<{
    ownerAgentId: number;
    productId: number;
    specId: string;
    cardContent: string;
    credentialFingerprint?: string | null;
    status: string;
    isLoop: number;
  }>
): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 12) {
    await db.insert(productCards).values(rows.slice(i, i + 12));
  }
}

/** 删除单张未售出的私有卡密。 */
export async function deleteAgentPrivateCardRepo(
  db: AppDatabase,
  agentId: number,
  cardId: number
): Promise<boolean> {
  const deleted = await db
    .delete(productCards)
    .where(
      and(
        eq(productCards.id, cardId),
        eq(productCards.ownerAgentId, agentId),
        eq(productCards.status, 'available')
      )
    )
    .returning({ id: productCards.id });
  return deleted.length > 0;
}
