import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { generateSecret, generateURI, verify } from 'otplib';
import { z } from 'zod';
import { decryptVersion, encrypt, keysFor, keyVersions, writeKey } from '../keys/index.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
type Principal = Subject & { session_id: string; slug: string; email: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const codeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(?:\d{6}|[A-F0-9]{32})$/);
function aad({ tenant, buyer }: Subject) {
  return `totp:${tenant}:${buyer}`;
}
async function step(
  actor: Subject,
  row: { sealed: string; key_version: number },
  token: string,
  previous?: number
) {
  if (!/^\d{6}$/.test(token)) return null;
  const secret = decryptVersion('mfa', row.key_version, aad(actor), row.sealed);
  const result = await verify({ strategy: 'totp', secret, token, afterTimeStep: previous });
  return result.valid && 'timeStep' in result ? result.timeStep : null;
}
export async function security(db: Db, { tenant, buyer, session_id }: Principal) {
  const [status] = await db.execute<{ enabled: boolean; remaining: number }>(sql`
 SELECT EXISTS(SELECT 1 FROM account_factors WHERE tenant=${tenant} AND buyer=${buyer} AND pending_session IS NULL) AS enabled,
 (SELECT count(*)::int FROM recovery_codes WHERE tenant=${tenant} AND buyer=${buyer}) AS remaining`);
  const sessions =
    await db.execute(sql`SELECT id,id=${session_id} AS current,created_at AS issued,expires_at AS expires
 FROM sessions WHERE tenant=${tenant} AND buyer=${buyer} AND expires_at>clock_timestamp() ORDER BY created_at DESC`);
  return { ...status, available: keyVersions('mfa').size > 0, sessions };
}
// 账号先于会话加锁。排队期间可能发生改密、停用或撤销，拿到两把锁后才检查时效。
export async function lockSession(tx: Db, actor: Subject & { session_id: string }, expectedHash?: string) {
  const { tenant, buyer, session_id } = actor;
  const account = await tx.execute(sql`SELECT 1 FROM accounts WHERE tenant=${tenant} AND buyer=${buyer}
    AND NOT suspended ${expectedHash === undefined ? sql`` : sql`AND password_hash=${expectedHash}`} FOR UPDATE`);
  if (!account.length) return false;
  const current = await tx.execute(sql`WITH locked AS MATERIALIZED (
    SELECT expires_at FROM sessions WHERE tenant=${tenant} AND buyer=${buyer} AND id=${session_id} FOR UPDATE
  ) SELECT 1 FROM locked WHERE expires_at>clock_timestamp()`);
  return current.length === 1;
}
export async function revoke(db: Db, actor: Principal, id: string) {
  const { tenant, buyer, session_id } = actor;
  return db.transaction(async (tx) => {
    if (!(await lockSession(tx, actor))) return false;
    const rows = await tx.execute(sql`DELETE FROM sessions WHERE tenant=${tenant} AND buyer=${buyer}
 AND id=${id} AND id<>${session_id} RETURNING id`);
    return rows.length === 1;
  });
}

// 调用方已锁定账号，验证码消费与会话签发或敏感变更必须在同一事务内完成。
export async function authorize(tx: Db, actor: Subject, code?: string) {
  const { tenant, buyer } = actor;
  const [factor] = await tx.execute<{
    sealed: string;
    key_version: number;
    last_step: string;
  }>(sql`SELECT sealed,key_version,last_step FROM account_factors
 WHERE tenant=${tenant} AND buyer=${buyer} AND pending_session IS NULL FOR UPDATE`);
  if (!factor) return 'off';
  if (!code) return 'required';
  if (code.length === 32) {
    const rows = await tx.execute(sql`DELETE FROM recovery_codes WHERE tenant=${tenant} AND buyer=${buyer}
    AND digest=${hash(code)} RETURNING digest`);
    return rows.length ? 'ok' : 'invalid';
  }
  const time = await step(actor, factor, code, Number(factor.last_step));
  if (time === null) return 'invalid';
  await tx.execute(
    sql`UPDATE account_factors SET last_step=${time} WHERE tenant=${tenant} AND buyer=${buyer}`
  );
  return 'ok';
}

export async function setup(tx: Db, actor: Principal) {
  using keys = keysFor('mfa');
  if (!keys.size) return null;
  const { version, key } = await writeKey(tx, 'mfa', actor.tenant, keys);
  const { tenant, buyer, session_id, email, slug } = actor;
  const secret = generateSecret();
  const rows = await tx.execute(sql`
 INSERT INTO account_factors(tenant,buyer,sealed,key_version,pending_session,expires_at)
 VALUES(${tenant},${buyer},${encrypt(key, aad(actor), secret)},${version},${session_id},clock_timestamp()+interval '10 minutes')
 ON CONFLICT(tenant,buyer) DO UPDATE SET sealed=excluded.sealed,key_version=excluded.key_version,pending_session=excluded.pending_session,expires_at=excluded.expires_at
 WHERE account_factors.pending_session IS NOT NULL RETURNING buyer`);
  if (!rows.length) return null;
  return { uri: generateURI({ issuer: `AcctHub-${slug}`, label: email, secret }) };
}

export async function endOthers(tx: Db, { tenant, buyer, session_id }: Principal) {
  await tx.execute(sql`DELETE FROM sessions WHERE tenant=${tenant} AND buyer=${buyer} AND id<>${session_id}`);
}
export async function confirm(db: Db, actor: Principal, code: string) {
  const { tenant, buyer, session_id } = actor;
  return db.transaction(async (tx) => {
    if (!(await lockSession(tx, actor))) return null;
    const [row] = await tx.execute<{
      sealed: string;
      key_version: number;
    }>(sql`SELECT sealed,key_version FROM account_factors
 WHERE tenant=${tenant} AND buyer=${buyer} AND pending_session=${session_id} AND expires_at>clock_timestamp() FOR UPDATE`);
    if (!row) return null;
    const time = await step(actor, row, code);
    if (time === null) return null;
    await tx.execute(
      sql`UPDATE account_factors SET pending_session=NULL,expires_at=NULL,last_step=${time} WHERE tenant=${tenant} AND buyer=${buyer}`
    );
    const codes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex').toUpperCase());
    await tx.execute(sql`INSERT INTO recovery_codes(tenant,buyer,digest) VALUES
 ${sql.join(
   codes.map((value) => sql`(${tenant},${buyer},${hash(value)})`),
   sql`,`
 )}`);
    await endOthers(tx, actor);
    return { codes };
  });
}
export async function disable(tx: Db, actor: Principal, code: string) {
  if ((await authorize(tx, actor, code)) !== 'ok') return null;
  await tx.execute(sql`DELETE FROM account_factors WHERE tenant=${actor.tenant} AND buyer=${actor.buyer}`);
  await endOthers(tx, actor);
  return { ok: true };
}
