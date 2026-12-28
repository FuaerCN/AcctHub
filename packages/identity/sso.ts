import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { SignedIn } from './index.ts';
import { lockSession } from './security.ts';

const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
const fresh = () => randomBytes(32).toString('hex');
export function prepareSso() {
  const cookie = fresh();
  return { cookie, challenge: digest(cookie) };
}

export async function issueSso(db: Db, actor: SignedIn, target: string, challenge: string) {
  return db.transaction(async (tx) => {
    if (actor.role !== 'agent' || !(await lockSession(tx, actor))) return null;
    const ticket = fresh();
    await tx.execute(
      sql`DELETE FROM account_sso WHERE tenant=${actor.tenant} AND session_id=${actor.session_id}`
    );
    await tx.execute(sql`INSERT INTO account_sso(digest,tenant,buyer,session_id,target,challenge)
 VALUES(${digest(ticket)},${actor.tenant},${actor.buyer},${actor.session_id},${target},${challenge})`);
    return ticket;
  });
}

export async function exchangeSso(db: Db, slug: string, target: string, ticket: string, cookie: string) {
  const proof = digest(ticket);
  return db.transaction(async (tx) => {
    const [actor] = await tx.execute<{
      tenant: string;
      buyer: string;
      session_id: string;
    }>(sql`SELECT tenant,buyer,session_id FROM account_sso
 WHERE digest=${proof} AND challenge=${digest(cookie)} AND target=${target} AND expires_at>clock_timestamp() AND tenant=(SELECT tenant FROM tenants WHERE slug=${slug})`);
    if (!actor || !(await lockSession(tx, actor))) return null;
    const { tenant, buyer, session_id } = actor;
    // 只允许同一租户的有效代理，授权时长不得超过原会话。
    const token = fresh();
    const rows = await tx.execute(sql`WITH consumed AS (
 DELETE FROM account_sso WHERE digest=${proof} AND tenant=${tenant} AND session_id=${session_id} AND expires_at>clock_timestamp() RETURNING session_id
 )
 INSERT INTO sessions(digest,tenant,buyer,expires_at)
 SELECT ${digest(token)},s.tenant,s.buyer,s.expires_at FROM sessions s JOIN consumed c ON c.session_id=s.id
 JOIN accounts a ON a.tenant=s.tenant AND a.buyer=s.buyer JOIN tenants t ON t.tenant=s.tenant
 WHERE s.tenant=${tenant} AND s.buyer=${buyer} AND t.slug=${slug} AND a.role='agent' AND NOT a.suspended AND s.expires_at>clock_timestamp()
 RETURNING id`);
    return rows.length === 1 ? token : null;
  });
}
