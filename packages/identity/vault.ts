import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { decryptVersion, encrypt, keysFor, writeKey } from '../keys/index.ts';

type Owner = { tenant: string; buyer: string };
const entry = z.strictObject({
  issuer: z.string().trim().max(60).default(''),
  account_name: z.string().trim().max(120).default(''),
  secret: z
    .string()
    .max(512)
    .transform((s) => s.replace(/[\s-]/g, '').toUpperCase().replace(/=+$/, ''))
    .pipe(z.string().regex(/^[A-Z2-7]{8,512}$/)),
  digits: z.union([z.literal(6), z.literal(8)]).default(6),
  period: z.union([z.literal(30), z.literal(60)]).default(30),
});
export const batch = z.strictObject({ items: z.array(entry).min(1).max(50) });
const binding = (a: Owner, id: string) => `vault:${a.tenant}:${a.buyer}:${id}`;
export async function add(db: Db, a: Owner, input: z.infer<typeof batch>) {
  return db.transaction(async (tx) => {
    const { tenant, buyer } = a;
    const [account] = await tx.execute(
      sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} and not suspended and password_hash<>'guest' for update`
    );
    if (!account) return null;
    const [total] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from authenticator_items where tenant=${tenant} and buyer=${buyer}`
    );
    if (total.n + input.items.length > 200) return null;
    using keys = keysFor('mfa');
    const { version, key } = await writeKey(tx, 'mfa', tenant, keys);
    const ids = input.items.map(() => randomUUID());
    const rows = input.items.map(
      (item, i) =>
        sql`(${tenant}::uuid,${buyer}::uuid,${ids[i]}::uuid,${encrypt(key, binding(a, ids[i]), JSON.stringify(item))},${version})`
    );
    await tx.execute(
      sql`insert into authenticator_items(tenant,buyer,id,sealed,key_version) values ${sql.join(rows, sql`,`)}`
    );
    return { ids };
  });
}
export async function list(db: Db, a: Owner) {
  const rows = await db.execute<{ id: string; key_version: number; sealed: string; created_at: string }>(
    sql`select id,key_version,sealed,created_at from authenticator_items where tenant=${a.tenant} and buyer=${a.buyer} order by created_at desc,id`
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      created_at: r.created_at,
      ...entry.parse(JSON.parse(decryptVersion('mfa', r.key_version, binding(a, r.id), r.sealed))),
    })),
  };
}
export async function remove(db: Db, a: Owner, id: string) {
  return (
    (
      await db.execute(
        sql`delete from authenticator_items where tenant=${a.tenant} and buyer=${a.buyer} and id=${id} returning id`
      )
    ).length === 1
  );
}
