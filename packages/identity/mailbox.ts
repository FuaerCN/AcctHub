import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { sendGuestCode } from '../mail/index.ts';
import { allowance, credentials } from './index.ts';

// 前缀含冒号，不可能与登录用的邮箱地址重合。一次性码和查单授权都只存摘要。
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const mailboxInput = credentials
  .pick({ slug: true, email: true })
  .extend({
    lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']),
    code: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[0-9a-f]{24}$/)
      .optional(),
    access: z.uuidv4().optional(),
    before: z.uuid().optional(),
    close: z.literal(true).optional(),
  })
  .refine((v) => (v.access ? !v.code && !(v.close && v.before) : !v.before && !v.close));

// 不创建账户、会员会话或持久凭证。后续发码不影响已验证页面，下一次验证成功才替换授权。
export async function guestMailbox(
  db: Db,
  tenant: string,
  input: z.infer<typeof mailboxInput>,
  source: string,
  deliver: typeof sendGuestCode = sendGuestCode
) {
  const { email, slug, code, lang, access, before, close } = input;
  const challenge = `receipt-code:${email}`;
  const grant = `receipt-read:${email}`;
  if (!access) {
    const purpose = code ? 'verify' : 'send';
    if (
      !(await allowance(db, ['mailbox', purpose, tenant, email].join(':'), code ? 6 : 2)) ||
      !(await allowance(db, ['mailbox', purpose, source].join(':'), code ? 30 : 12)) ||
      (!code && !(await allowance(db, 'mail:global', 120)))
    )
      return 'limited';
  }
  return db.transaction(async (tx) => {
    if (!access && !code) {
      const value = randomBytes(12).toString('hex');
      await tx.execute(sql`delete from guest_codes where (tenant,email) in
        (select tenant,email from guest_codes where tenant=${tenant} and expires_at<=now() limit 50 for update skip locked)`);
      await tx.execute(sql`insert into guest_codes(tenant,email,digest,expires_at)
        values(${tenant},${challenge},${hash(value)},clock_timestamp()+interval '15 minutes')
        on conflict(tenant,email) do update set digest=excluded.digest,expires_at=excluded.expires_at`);
      await deliver(tx, tenant, { email, slug }, value, lang, true);
      return { ok: true as const };
    }
    const token = access ?? randomUUID();
    if (code) {
      const [exchanged] = await tx.execute(sql`with used as (
        delete from guest_codes where tenant=${tenant} and email=${challenge} and digest=${hash(code)} and expires_at>clock_timestamp() returning expires_at
      ) insert into guest_codes(tenant,email,digest,expires_at)
        select ${tenant},${grant},${hash(token)},expires_at from used
        on conflict(tenant,email) do update set digest=excluded.digest,expires_at=excluded.expires_at returning tenant`);
      if (!exchanged) return null;
    }
    const scope = sql`tenant=${tenant} and email=${grant} and digest=${hash(token)}`;
    if (close) {
      await tx.execute(sql`delete from guest_codes where ${scope}`);
      return { ok: true as const };
    }
    const [verified] = await tx.execute<{
      seconds: number;
    }>(sql`select floor(extract(epoch from expires_at-clock_timestamp()))::int as seconds
      from guest_codes where ${scope} and expires_at>clock_timestamp() for share`);
    if (!verified || verified.seconds < 1) return null;
    const items = await tx.execute<{
      buyer: string;
      requestId: string;
      sku: string;
    }>(sql`select r.buyer,r.request_id as "requestId",r.sku
      from guest_receipts r join accounts a using(tenant,buyer) join checkouts c using(tenant,buyer,request_id)
      where r.tenant=${tenant} and r.email=${email} and not a.suspended and ${mailboxScope(token)}
      ${before ? sql`and (r.created_at,r.buyer)<(select created_at,buyer from guest_receipts where tenant=${tenant} and email=${email} and buyer=${before})` : sql``}
      order by r.created_at desc,r.buyer desc limit 51`);
    return { access: token, seconds: verified.seconds, items: items.slice(0, 50), more: items.length > 50 };
  });
}

// 发码后生成的交易、已关联会员订单都排除；每次操作重新验证，不能仅依赖首次列表。
export function mailboxScope(token: string) {
  return sql`r.member is null and exists (
    select from guest_codes g where g.tenant=r.tenant and g.email='receipt-read:'||r.email
    and g.digest=${hash(token)} and g.expires_at>clock_timestamp() and c.created_at<=g.expires_at-interval '15 minutes')`;
}
