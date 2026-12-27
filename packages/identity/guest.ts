import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { sendGuestCode } from '../mail/index.ts';
import { issueSession } from './index.ts';

type Guest = { slug: string; email: string; lang: string; recover?: boolean };
const digest = (code: string) => createHash('sha256').update(code).digest('hex');
export async function requestGuest(db: Db, { slug, email, lang, recover = false }: Guest) {
  const code = randomBytes(12).toString('hex');
  await db.transaction(async (tx) => {
    const [row] = await tx.execute<{ tenant: string }>(sql`select tenant from tenants t where slug=${slug}
   and not exists(select 1 from accounts a where a.tenant=t.tenant and a.email=${email}
    and (a.password_hash<>'guest' or a.role<>'member' or a.suspended))
   and (not ${recover}::boolean or exists(select 1 from accounts a where a.tenant=t.tenant and a.email=${email}))`);
    if (!row) return;
    await tx.execute(sql`delete from guest_codes where (tenant,email) in
    (select tenant,email from guest_codes where expires_at<=now() limit 50 for update skip locked)`);
    await tx.execute(sql`insert into guest_codes(tenant,email,digest,expires_at) values
    (${row.tenant},${email},${digest(code)},clock_timestamp()+interval '15 minutes')
    on conflict(tenant,email) do update set digest=excluded.digest,expires_at=excluded.expires_at`);
    await sendGuestCode(tx, row.tenant, { slug, email }, code, lang);
  });
}

export function enterGuest(db: Db, { slug, email, code, recover = false }: Guest & { code: string }) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      tenant: string;
    }>(sql`delete from guest_codes where tenant=(select tenant from tenants where slug=${slug})
  and email=${email} and digest=${digest(code)} and expires_at>clock_timestamp() returning tenant`);
    if (!row) return null;
    const { tenant } = row;
    if (!recover)
      await tx.execute(sql`insert into accounts(tenant,email,password_hash)
    values(${tenant},${email},'guest') on conflict(tenant,email) do nothing`);
    const [account] = await tx.execute<{
      buyer: string;
    }>(sql`select buyer from accounts where tenant=${tenant} and email=${email}
    and not suspended and password_hash='guest' and role='member' for update`);
    if (!account) return null;
    const factors = await tx.execute(
      sql`select 1 from account_factors where tenant=${tenant} and buyer=${account.buyer} and pending_session is null`
    );
    if (factors.length) return null;
    return { token: await issueSession(tx, tenant, account.buyer) };
  });
}
