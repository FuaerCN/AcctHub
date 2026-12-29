import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { cancelReset, notify } from '../mail/index.ts';
import { bindReferral } from '../referrals/index.ts';
import { authorize, disable, lockSession, setup } from './security.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
type Principal = Subject & {
  displayName?: string | null;
  email: string;
  role: 'admin' | 'agent' | 'member';
  slug: string;
};
export type SignedIn = Principal & {
  duty?: import('../contracts/staff.ts').Duty | null;
  session_id: string;
  guest?: boolean;
};
export const passwordSchema = z.string().min(12).max(128);
export const displayNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .refine((value) =>
    Array.from(value).every((c) => (c.codePointAt(0) ?? 0) >= 32 && c.codePointAt(0) !== 127)
  );
export const credentials = z.strictObject({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: passwordSchema,
});
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('hex');

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });
}
export async function hash(password: string) {
  const salt = random();
  return ['s1', salt, (await derive(password, salt)).toString('hex')].join(':');
}
export async function verify(password: string, stored?: string) {
  const [version, salt, hex] = (stored ?? '').split(':');
  const actual = await derive(password, salt || random());
  const expected = Buffer.from(hex ?? '', 'hex');
  return version === 's1' && actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createTenant(db: Db, slug: string, email: string, password: string): Promise<Subject> {
  const input = credentials.parse({ slug, email, password });
  const encoded = await hash(input.password);
  return db.transaction(async (tx) => {
    const [record] = await tx.execute<{ tenant: string }>(
      sql`INSERT INTO tenants(slug) VALUES (${input.slug}) RETURNING tenant`
    );
    const [actor] = await tx.execute<Subject>(sql`INSERT INTO accounts(tenant,email,password_hash,role)
   VALUES (${record.tenant},${input.email},${encoded},'admin') RETURNING tenant,buyer`);
    return actor;
  });
}

export async function updateDisplayName(db: Db, actor: Subject, name: string) {
  const rows = await db.execute(
    sql`UPDATE accounts SET display_name=${displayNameSchema.parse(name)} WHERE tenant=${actor.tenant} AND buyer=${actor.buyer} AND NOT suspended RETURNING buyer`
  );
  return rows.length === 1;
}

export const setupInput = z.strictObject({
  setup_secret: z.string().min(32).max(128),
  admin_email: credentials.shape.email,
  admin_password: passwordSchema,
  admin_display_name: displayNameSchema,
  brand_name: z.string().trim().min(2).max(48),
  brand_tagline: z.string().trim().max(120),
});
function setupKey() {
  const key = process.env.STORE_SETUP_SECRET;
  return key && key.length >= 32 && key.length <= 128 && key.trim() === key ? key : undefined;
}
export async function setupStatus(db: Db) {
  const [state] = await db.execute<{ initialized: boolean }>(
    sql`SELECT EXISTS(SELECT 1 FROM tenants) AS initialized`
  );
  return {
    initialized: state.initialized,
    requires_setup: !state.initialized,
    is_production: true,
    has_admin_secret: !state.initialized && !!setupKey(),
  };
}

export async function initializeStore(db: Db, input: z.infer<typeof setupInput>) {
  const key = setupKey();
  if (!key || !timingSafeEqual(Buffer.from(digest(key)), Buffer.from(digest(input.setup_secret))))
    return null;
  if ((await setupStatus(db)).initialized) return null;
  const encoded = await hash(input.admin_password);
  return db.transaction(async (tx) => {
    // 排斥并发安装和命令行创建店铺。持锁后重新检查，店铺、管理员与会话同事务提交。
    await tx.execute(sql`LOCK TABLE tenants IN SHARE ROW EXCLUSIVE MODE`);
    if ((await setupStatus(tx)).initialized) return null;
    const [shop] = await tx.execute<{ tenant: string }>(
      sql`INSERT INTO tenants(slug,brand,seo_description) VALUES('main',${input.brand_name},${input.brand_tagline}) RETURNING tenant`
    );
    const [admin] =
      await tx.execute<Subject>(sql`INSERT INTO accounts(tenant,email,password_hash,role,display_name)
    VALUES (${shop.tenant},${input.admin_email},${encoded},'admin',${input.admin_display_name}) RETURNING tenant,buyer`);
    return { ok: true, initialized: true, token: await issueSession(tx, admin.tenant, admin.buyer) };
  });
}

export async function issueSession(db: Db, tenant: string, buyer: string) {
  const token = random();
  await db.execute(sql`INSERT INTO sessions(digest,tenant,buyer,expires_at)
 VALUES (${digest(token)},${tenant},${buyer},clock_timestamp()+interval '12 hours')`);
  return token;
}

export async function session(db: Db, token: string): Promise<SignedIn | undefined> {
  const [actor] = await db.execute<SignedIn>(sql`
 SELECT (select duty from staff_assignments s where s.tenant=accounts.tenant and s.buyer=accounts.buyer and s.accepted_at is not null and s.revoked_at is null and (sessions.assignment is null or s.id=sessions.assignment) order by s.accepted_at,s.id limit 1) as duty,tenant,buyer,role,email,display_name AS "displayName",slug,password_hash='guest' as guest,sessions.id AS session_id FROM sessions JOIN accounts USING(tenant,buyer)
 JOIN tenants USING(tenant) WHERE not suspended AND digest=${digest(token)} AND expires_at>clock_timestamp()`);
  return actor;
}
export async function logout(db: Db, token: string) {
  await db.execute(sql`DELETE FROM sessions WHERE digest=${digest(token)}`);
}

// 在执行昂贵的口令派生前，使用数据库原子计数，同一身份共享多实例限额。
export async function allowance(db: Db, key: string, limit = 10) {
  const rows = await db.execute(sql`
 WITH expired AS (
   DELETE FROM auth_limits WHERE scope IN (
     SELECT scope FROM auth_limits WHERE expires_at < statement_timestamp() - interval '1 hour'
       AND scope <> ${digest(key)} ORDER BY expires_at LIMIT 8 FOR UPDATE SKIP LOCKED
   )
 ), revoked AS (
   DELETE FROM sessions WHERE digest IN (
     SELECT digest FROM sessions WHERE expires_at <= statement_timestamp()
       ORDER BY expires_at LIMIT 8 FOR UPDATE SKIP LOCKED
   )
 )
 INSERT INTO auth_limits(scope,attempts,expires_at) VALUES (${digest(key)},1,clock_timestamp()+interval '1 minute')
 ON CONFLICT(scope) DO UPDATE SET
 attempts=CASE WHEN auth_limits.expires_at<=statement_timestamp() THEN 1 ELSE auth_limits.attempts+1 END,
 expires_at=CASE WHEN auth_limits.expires_at<=statement_timestamp() THEN excluded.expires_at ELSE auth_limits.expires_at END
 WHERE auth_limits.expires_at<=statement_timestamp() OR auth_limits.attempts<${limit}
 RETURNING attempts`);
  return rows.length === 1;
}

export async function authenticate(
  db: Db,
  input: z.infer<typeof credentials> & { code?: string; invite?: string; displayName?: string },
  register: boolean
) {
  const { slug, email, password } = input;
  if (register) {
    const encoded = await hash(password);
    return db.transaction(async (tx) => {
      const [created] = await tx.execute<Omit<Principal, 'slug'>>(sql`
   INSERT INTO accounts(tenant,email,password_hash,display_name)
   SELECT tenant,${email},${encoded},${input.displayName ?? null} FROM tenants WHERE slug=${slug}
   ON CONFLICT (tenant,email) DO NOTHING RETURNING tenant,buyer,role,email`);
      if (!created) return null;
      if (input.invite) await bindReferral(tx, created, input.invite);
      await notify(tx, created, 'registered');
      const token = await issueSession(tx, created.tenant, created.buyer);
      return { token, role: created.role, email, slug };
    });
  }
  const [account] = await db.execute<Principal & { password_hash: string }>(sql`
 SELECT tenant,buyer,role,email,slug,password_hash FROM accounts JOIN tenants USING(tenant)
 WHERE slug=${slug} AND email=${email}`);
  if (!(await verify(password, account?.password_hash)) || !account) return null;
  return db.transaction(async (tx) => {
    // 口令校验期间若发生改密，旧校验结果不能签发新会话。
    const [current] = await tx.execute<
      Pick<Principal, 'role'>
    >(sql`SELECT role FROM accounts WHERE tenant=${account.tenant}
   AND buyer=${account.buyer} AND not suspended AND password_hash=${account.password_hash} FOR UPDATE`);
    if (!current) return null;
    const factor = await authorize(tx, account, input.code);
    if (factor === 'required') return { factorRequired: true };
    if (factor === 'invalid') return null;
    const token = await issueSession(tx, account.tenant, account.buyer);
    return { token, role: current.role, email, slug };
  });
}
async function reauthenticate<T>(
  db: Db,
  { tenant, buyer, session_id }: SignedIn,
  current: string,
  run: (tx: Db) => Promise<T>
) {
  const [row] = await db.execute<{ password_hash: string }>(sql`SELECT password_hash FROM accounts
 WHERE tenant=${tenant} AND buyer=${buyer}`);
  if (!(await verify(current, row?.password_hash)) || !row) return null;
  return db.transaction(async (tx) => {
    if (!(await lockSession(tx, { tenant, buyer, session_id }, row.password_hash))) return null;
    return run(tx);
  });
}
export function configureFactor(db: Db, actor: SignedIn, password: string, code?: string) {
  return reauthenticate<{ ok: boolean } | { uri: string } | null>(db, actor, password, (tx) =>
    code ? disable(tx, actor, code) : setup(tx, actor)
  );
}
export async function changePassword(db: Db, actor: SignedIn, current: string, next: string, code?: string) {
  const { tenant, buyer } = actor;
  const encoded = await hash(passwordSchema.parse(next));
  return reauthenticate(db, actor, current, async (tx) => {
    const factor = await authorize(tx, actor, code);
    if (factor === 'required' || factor === 'invalid') return false;
    await tx.execute(sql`UPDATE accounts SET password_hash=${encoded}
   WHERE tenant=${tenant} AND buyer=${buyer}`);
    await tx.execute(sql`DELETE FROM sessions WHERE tenant=${tenant} AND buyer=${buyer}`);
    await cancelReset(tx, actor);
    await notify(tx, actor, 'changed');
    return true;
  });
}

type Mailbox = { email: string; slug: string; lang: string };
export async function requestReset(db: Db, input: Mailbox) {
  await db.transaction(async (tx) => {
    const [account] =
      await tx.execute<Subject>(sql`SELECT tenant,buyer FROM accounts JOIN tenants USING(tenant)
   WHERE email=${input.email} AND slug=${input.slug} FOR UPDATE OF accounts`);
    if (!account) return;
    await cancelReset(tx, account);
    const value = randomBytes(16).toString('hex');
    await tx.execute(
      sql`INSERT INTO password_resets(tenant,buyer,digest) VALUES(${account.tenant},${account.buyer},${digest(value)})`
    );
    await notify(tx, account, 'reset', value, input.lang);
  });
}
export async function resetPassword(
  db: Db,
  input: Mailbox & { reset: string; password: string; code?: string }
) {
  return db.transaction(async (tx) => {
    const [account] =
      await tx.execute<Subject>(sql`SELECT tenant,buyer FROM accounts JOIN tenants USING(tenant)
    WHERE email=${input.email} AND slug=${input.slug} FOR UPDATE OF accounts`);
    if (!account) return false;
    const { tenant, buyer } = account;
    const valid = await tx.execute(sql`SELECT 1 FROM password_resets WHERE tenant=${tenant} AND buyer=${buyer}
    AND digest=${digest(input.reset)} AND expires_at>clock_timestamp() FOR UPDATE`);
    if (!valid.length) return false;
    const factor = await authorize(tx, account, input.code);
    if (factor === 'required' || factor === 'invalid') return false;
    const encoded = await hash(passwordSchema.parse(input.password));
    await tx.execute(
      sql`UPDATE accounts SET password_hash=${encoded} WHERE tenant=${tenant} AND buyer=${buyer}`
    );
    await tx.execute(sql`DELETE FROM sessions WHERE tenant=${tenant} AND buyer=${buyer}`);
    await cancelReset(tx, account);
    await notify(tx, account, 'changed', '', input.lang);
    return true;
  });
}

export async function resetMember(
  db: Db,
  admin: SignedIn,
  target: { buyer: string; version: number; password: string }
) {
  if (admin.role !== 'admin' || admin.duty || admin.buyer === target.buyer) return false;
  const { tenant } = admin;
  const encoded = await hash(passwordSchema.parse(target.password));
  return db.transaction(async (tx) => {
    const [member] = await tx.execute(
      sql`update accounts set password_hash=${encoded},action_version=action_version+1 where tenant=${tenant} and buyer=${target.buyer} and role<>'admin' and password_hash<>'guest' and action_version=${target.version} returning buyer`
    );
    if (!member) return false;
    const owner = { tenant, buyer: target.buyer };
    await tx.execute(
      sql`insert into member_password_changes(tenant,actor,buyer,version) values(${tenant},${admin.buyer},${target.buyer},${target.version + 1})`
    );
    await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${target.buyer}`);
    await cancelReset(tx, owner);
    await notify(tx, owner, 'changed');
    return true;
  });
}
