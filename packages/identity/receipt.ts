import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { sendGuestCode } from '../mail/index.ts';
import { hash, type SignedIn, verify } from './index.ts';
import { mailboxScope } from './mailbox.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export type ReceiptActor = {
  tenant: string;
  buyer: string;
  slug: string;
  email: string;
  receiptSku: string;
  role: 'member';
};
export async function shopTenant(db: Db, slug: string) {
  const [row] = await db.execute<{ tenant: string }>(sql`select tenant from tenants where slug=${slug}`);
  return row?.tenant;
}
export async function createReceipt(
  db: Db,
  tenant: string,
  input: { sku: string; email: string; secret: string; password?: string },
  encoder: (password: string) => Promise<string> = hash
) {
  const encoded = input.password ? await encoder(input.password) : null;
  const key = digest(input.secret);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
    const [prior] = await tx.execute<{ tenant: string; sku: string; email: string }>(
      sql`select tenant,sku,email from guest_receipts where digest=${key}`
    );
    if (prior) return prior.tenant === tenant && prior.sku === input.sku && prior.email === input.email;
    // 不把未核验的邮箱用作账户名，避免占用注册邮箱或进入已有会员钱包。
    const buyer = randomUUID();
    await tx.execute(
      sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},${`${buyer}@guest.invalid`},'receipt')`
    );
    await tx.execute(
      sql`insert into guest_receipts(tenant,buyer,sku,email,digest,passphrase) values(${tenant},${buyer},${input.sku},${input.email},${key},${encoded})`
    );
    return true;
  });
}
export async function receiptActor(db: Db, token: string, owner?: SignedIn) {
  const [mailbox, buyer] = token.split('.');
  const [row] =
    await db.execute<ReceiptActor>(sql`select r.tenant,r.buyer,t.slug,r.email,r.sku as "receiptSku",a.role
 from guest_receipts r join tenants t using(tenant) join accounts a using(tenant,buyer)
 ${buyer ? sql`join checkouts c using(tenant,buyer,request_id)` : sql``}
 where ${buyer ? sql`r.buyer=${buyer} and ${mailboxScope(mailbox)}` : owner ? sql`r.tenant=${owner.tenant} and r.member=${owner.buyer} and r.buyer=${token}` : sql`r.digest=${digest(token)}`}
 and not a.suspended and a.role='member' and a.password_hash='receipt'`);
  return row;
}
export async function recoverReceipt(
  db: Db,
  tenant: string,
  email: string,
  id: string,
  password: string,
  check: (password: string, stored?: string) => Promise<boolean> = verify
) {
  const [row] = await db.execute<{
    buyer: string;
    digest: string;
    passphrase: string | null;
  }>(sql`select r.buyer,r.digest,r.passphrase from guest_receipts r join checkouts c using(tenant,buyer,request_id)
 where r.tenant=${tenant} and r.email=${email} and (r.request_id=${id} or c.order_id=${id})`);
  if (!(await check(password, row?.passphrase ?? undefined)) || !row?.passphrase) return null;
  const token = randomUUID();
  const [updated] = await db.execute(
    sql`update guest_receipts set digest=${digest(token)} where tenant=${tenant} and buyer=${row.buyer} and digest=${row.digest} returning buyer`
  );
  return updated ? { token } : null;
}
export async function linkReceipts(db: Db, actor: SignedIn, lang: string, code?: string) {
  const { tenant, buyer, email, slug } = actor;
  return db.transaction(async (tx) => {
    if (!code) {
      const value = randomBytes(12).toString('hex');
      await tx.execute(sql`insert into guest_links(tenant,member,email,digest) values(${tenant},${buyer},${email},${digest(value)})
 on conflict(tenant,member) do update set email=excluded.email,digest=excluded.digest,issued_at=clock_timestamp()`);
      await sendGuestCode(tx, tenant, { slug, email }, value, lang);
      return true;
    }
    const [link] = await tx.execute<{ issued_at: string }>(
      sql`delete from guest_links where tenant=${tenant} and member=${buyer} and email=${email} and digest=${digest(code)} and issued_at>clock_timestamp()-interval '15 minutes' returning issued_at::text`
    );
    if (!link) return false;
    await tx.execute(
      sql`update guest_receipts set member=${buyer} where tenant=${tenant} and email=${email} and member is null and request_id is not null and created_at<=${link.issued_at}::timestamptz`
    );
    return true;
  });
}
export async function linkedReceipts(db: Db, { tenant, buyer }: SignedIn, before?: string) {
  return db.execute<{ buyer: string; email: string; sku: string; requestId: string }>(
    sql`select buyer,email,sku,request_id as "requestId" from guest_receipts where tenant=${tenant} and member=${buyer} and request_id is not null ${before ? sql`and (created_at,buyer)<(select created_at,buyer from guest_receipts where tenant=${tenant} and member=${buyer} and buyer=${before})` : sql``} order by created_at desc,buyer desc limit 51`
  );
}
