import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
export function grantAgent(
  db: PostgresJsDatabase,
  { tenant, buyer }: { tenant: string; buyer: string },
  email: string
) {
  return db.transaction(async (tx) => {
    const [member] = await tx.execute<{ buyer: string }>(
      sql`update accounts set role='agent' where tenant=${tenant} and email=${email} and not suspended and password_hash<>'guest' and role in ('member','agent') returning buyer`
    );
    if (!member) return false;
    await tx.execute(
      sql`insert into agent_grants(tenant,buyer,granted_by) values(${tenant},${member.buyer},${buyer}) on conflict do nothing`
    );
    return true;
  });
}
