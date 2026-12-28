import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';
export const block = z.strictObject({
  ip_pattern: z
    .string()
    .trim()
    .max(64)
    .refine((value) => {
      const [ip, prefix, ...rest] = value.split('/');
      const flag = z.ipv4().safeParse(ip).success;
      return (
        (flag || z.ipv6().safeParse(ip).success) &&
        !rest.length &&
        (prefix === undefined || (/^[1-9]\d{0,2}$/.test(prefix) && Number(prefix) <= (flag ? 32 : 128)))
      );
    }),
  reason: z.string().trim().max(200),
});
export async function blocked(db: Db, tenant: string) {
  return db.execute(
    sql`select b.id,b.network::text as ip_pattern,b.reason,b.created_at,a.email as created_by from order_blocks b join accounts a on a.tenant=b.tenant and a.buyer=b.actor where b.tenant=${tenant} order by b.id desc`
  );
}
export async function addBlock(db: Db, actor: Actor, data: z.infer<typeof block>) {
  const [row] = await db.execute(
    sql`insert into order_blocks(tenant,actor,network,reason) values(${actor.tenant},${actor.buyer},network(${data.ip_pattern}::inet),${data.reason}) on conflict do nothing returning id`
  );
  if (!row) throw new Conflict('CONFLICT');
  return { item: (await blocked(db, actor.tenant)).find((b) => b.id === row.id) };
}
export async function unblock(db: Db, tenant: string, id: number) {
  const rows = await db.execute(
    sql`delete from order_blocks where tenant=${tenant} and id=${id} returning id`
  );
  if (!rows.length) throw new Conflict('STALE');
  return { ok: true };
}
export async function checkSource(db: Db, tenant: string, address?: string) {
  const [match] = await db.execute(
    sql`select 1 from order_blocks where tenant=${tenant} and (${address ?? null}::inet is null or ${address ?? null}::inet <<=network) limit 1`
  );
  if (match) throw new Conflict('FORBIDDEN');
}
export async function pendingQuota(db: Db, actor: Actor, address?: string) {
  const { tenant, buyer } = actor;
  const [rule] = await db.execute<{ per_ip: number; per_buyer: number }>(
    sql`select per_ip,per_buyer from fulfillment_limits where tenant=${tenant} order by version desc limit 1`
  );
  if (!rule || (!rule.per_ip && !rule.per_buyer)) return;
  if (rule.per_ip && !address) throw new Conflict('FORBIDDEN');
  if (rule.per_ip)
    await db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${tenant}::text||':pending:'||host(${address}::inet),0))`
    );
  const [limit] =
    await db.execute(sql`select 1 from checkouts where tenant=${tenant} and state='pending' and created_at>clock_timestamp()-interval '10 minutes'
having (${rule.per_ip}::int>0 and count(*) filter(where source_address=${address ?? null}::inet)>=${rule.per_ip}::int)
or (${rule.per_buyer}::int>0 and count(*) filter(where buyer=${buyer}::uuid)>=${rule.per_buyer}::int)`);
  if (limit) throw new Conflict('RATE_LIMITED');
}
