import { and, desc, eq, sql } from 'drizzle-orm';
import { userTotpVault } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export const MAX_USER_TOTP_VAULT_ITEMS = 100;
const TOTP_VAULT_D1_CHUNK_SIZE = 12;

export async function countUserTotpVaultRecordsRepo(db: AppDatabase, userId: number): Promise<number> {
  const [row] = await db
    .select({ c: sql<number>`count(*)` })
    .from(userTotpVault)
    .where(eq(userTotpVault.userId, userId));
  return Number(row?.c || 0);
}

export async function listUserTotpVaultRecords(db: AppDatabase, userId: number) {
  return db
    .select()
    .from(userTotpVault)
    .where(eq(userTotpVault.userId, userId))
    .orderBy(desc(userTotpVault.id))
    .limit(MAX_USER_TOTP_VAULT_ITEMS);
}

export async function insertUserTotpVaultRecord(
  db: AppDatabase,
  input: {
    userId: number;
    issuer: string;
    accountName: string;
    encryptedSecret: string;
    digits: number;
    period: number;
  }
): Promise<number> {
  const [inserted] = await db.insert(userTotpVault).values(input).returning({ id: userTotpVault.id });
  return inserted.id;
}

export async function insertUserTotpVaultRecordsBatch(
  db: AppDatabase,
  items: Array<{
    userId: number;
    issuer: string;
    accountName: string;
    encryptedSecret: string;
    digits: number;
    period: number;
  }>
): Promise<number> {
  if (items.length === 0) return 0;
  const statements = [];
  for (let offset = 0; offset < items.length; offset += TOTP_VAULT_D1_CHUNK_SIZE) {
    const chunk = items.slice(offset, offset + TOTP_VAULT_D1_CHUNK_SIZE);
    statements.push(db.insert(userTotpVault).values(chunk));
  }
  await db.batch(statements as [(typeof statements)[0], ...typeof statements]);
  return items.length;
}

export async function deleteUserTotpVaultRecord(db: AppDatabase, id: number, userId: number): Promise<void> {
  await db.delete(userTotpVault).where(and(eq(userTotpVault.id, id), eq(userTotpVault.userId, userId)));
}
