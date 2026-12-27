import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { z } from 'zod';
import type { staffChange } from '../contracts/staff.ts';

type Actor = { tenant: string; buyer: string; role?: string };
export function staff(db: Db, { tenant, buyer, role }: Actor) {
  return db.execute(sql`select s.id,a.email,s.duty,s.accepted_at is not null as active,s.expires_at as expires
   from staff_assignments s join accounts a using(tenant,buyer)
   where s.tenant=${tenant} and (${role === 'admin'} or s.buyer=${buyer}) and s.revoked_at is null
   and (s.accepted_at is not null or s.expires_at>clock_timestamp()) order by s.created_at desc`);
}
export function assign(db: Db, { tenant, buyer, role }: Actor, cmd: z.infer<typeof staffChange>) {
  return db.transaction(async (tx) => {
    if (cmd.action === 'accept') {
      const row = await tx.execute(sql`update staff_assignments set accepted_at=clock_timestamp()
        where tenant=${tenant} and buyer=${buyer} and id=${cmd.id} and revoked_at is null and accepted_at is null
        and expires_at>clock_timestamp() returning id`);
      return row.length === 1;
    }
    if (role !== 'admin') return false;
    if (cmd.action === 'revoke') {
      const [row] = await tx.execute<{
        buyer: string;
      }>(sql`update staff_assignments set revoked_at=clock_timestamp(),revoked_by=${buyer}
       where tenant=${tenant} and id=${cmd.id} and revoked_at is null returning buyer`);
      if (!row) return false;
      await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${row.buyer}`);
      return true;
    }
    const [person] = await tx.execute<{
      buyer: string;
    }>(sql`select buyer from accounts where tenant=${tenant} and email=${cmd.email}
      and role<>'admin' and buyer<>${buyer} and not suspended and password_hash<>'guest' for update`);
    if (!person) return false;
    await tx.execute(sql`update staff_assignments set revoked_at=clock_timestamp(),revoked_by=${buyer} where tenant=${tenant}
      and buyer=${person.buyer} and accepted_at is null and revoked_at is null and expires_at<=clock_timestamp()`);
    const row =
      await tx.execute(sql`insert into staff_assignments(tenant,buyer,issuer,duty) values(${tenant},${person.buyer},${buyer},${cmd.duty})
     on conflict do nothing returning id`);
    return row.length === 1;
  });
}
