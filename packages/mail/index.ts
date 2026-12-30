import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { decryptVersion, encrypt, keysFor, keyVersions, writeKey } from '../keys/index.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
type Kind = 'registered' | 'changed' | 'reset' | 'restock' | 'expiry' | 'alert' | 'price';
function config() {
  const versions = keyVersions('mail'),
    from = process.env.MAIL_FROM,
    gateway = process.env.MAIL_GATEWAY_URL,
    api = gateway ? process.env.MAIL_GATEWAY_TOKEN : process.env.RESEND_API_KEY;
  if (
    gateway &&
    (!URL.canParse(gateway) ||
      new URL(gateway).protocol !== 'https:' ||
      new URL(gateway).username ||
      new URL(gateway).password)
  )
    return null;
  if (!versions.size || !from || !api) return null;
  return { versions, from, api, url: gateway || 'https://api.resend.com/emails' };
}
export function enabled() {
  return !!config();
}

const text = {
  'zh-CN': {
    alert: '运营提醒，请登录核对。finance 表示财务异常，paused 表示暂停，resumed 表示恢复。',
    expiry: '您的订阅或席位即将到期。以下为商品、订单和到期时间（UTC）。',
    restock: '您订阅的商品已补货，库存以店铺当前显示为准。',
    price: '商品已降至目标价格，实际价格以结账时为准。',
    guest: '游客登录码，15 分钟内有效，请勿转发。',
    mailbox: '游客订单一次性查单码，发码后 15 分钟内可查看本店未关联订单。请勿转发。',
    registered: '账号已注册',
    changed: '账号密码已修改，所有会话已退出。',
    reset: '请在15分钟内输入以下一次性找回码。如非本人操作，请忽略。',
  },
  'zh-TW': {
    alert: '營運提醒，請登入核對。finance 為財務異常，paused 為暫停，resumed 為恢復。',
    expiry: '您的訂閱或席位即將到期。以下為商品、訂單與到期時間（UTC）。',
    restock: '您訂閱的商品已補貨，庫存以商店目前顯示為準。',
    price: '商品已降至目標價格，實際價格以結帳時為準。',
    guest: '訪客登入碼，15 分鐘內有效，請勿轉發。',
    mailbox: '訪客訂單一次性查單碼，發碼後 15 分鐘內可查看本店未關聯訂單。請勿轉發。',
    registered: '帳號已註冊',
    changed: '密碼已修改，所有裝置已登出。',
    reset: '請在15分鐘內輸入以下一次性重設碼。如非本人操作，請忽略。',
  },
  en: {
    alert: 'Sign in to review this finance discrepancy or trading status change.',
    expiry: 'Your subscription or seat expires soon. Item, order and expiry time (UTC) follow.',
    restock: 'Your item is back in stock. Check the store for current availability.',
    price: 'Your item reached its target price. Confirm the current price at checkout.',
    guest: 'Guest sign-in code. Expires in 15 minutes. Do not share it.',
    mailbox:
      'One-time guest order code. Access unlinked orders at this store for 15 minutes from issue. Do not share.',
    registered: 'Account registered',
    changed: 'Password changed. All sessions signed out.',
    reset: 'Enter this one-time reset code within 15 minutes. Ignore if not requested.',
  },
  ja: {
    alert: '照合異常または取引状態の変更です。ログインして確認してください。',
    expiry:
      'サブスクリプションまたは共有席の期限が近づいています。商品、注文番号、有効期限（UTC）をご確認ください。',
    restock: 'ご希望の商品が再入荷しました。最新の在庫は店舗でご確認ください。',
    price: '商品が希望価格まで下がりました。購入時に最新の価格をご確認ください。',
    guest: 'ゲストログインコード。有効期限は15分です。共有しないでください。',
    mailbox:
      'ゲスト注文の確認コードです。発行から15分間、この店舗で未連携の注文を確認できます。転送しないでください。',
    registered: 'アカウント登録完了',
    changed: 'パスワード変更済み。全端末からログアウトしました。',
    reset: '15分以内に再設定コードを入力してください。心当たりがない場合は無視してください。',
  },
  ko: {
    alert: '정산 오류 또는 거래 상태 변경입니다. 로그인하여 확인하세요.',
    expiry: '구독 또는 공유 좌석 이용 기간이 곧 만료됩니다. 상품, 주문 번호 및 만료 시각(UTC)을 확인하세요.',
    restock: '신청하신 상품이 재입고되었습니다. 현재 재고는 매장에서 확인하세요.',
    price: '상품이 목표 가격에 도달했습니다. 결제 시 최신 가격을 확인하세요.',
    guest: '게스트 로그인 코드입니다. 15분간 유효하며 공유하지 마세요.',
    mailbox:
      '비회원 주문 일회용 조회 코드입니다. 발급 후 15분 동안 이 상점에 연결되지 않은 주문을 조회할 수 있습니다. 공유하지 마세요.',
    registered: '계정 등록 완료',
    changed: '비밀번호가 변경되고 모든 세션이 종료되었습니다.',
    reset: '15분 안에 일회용 재설정 코드를 입력하세요. 요청하지 않았다면 무시하세요.',
  },
};
export async function notify(
  db: Db,
  { tenant, buyer }: Subject,
  kind: Kind,
  code = '',
  lang = 'zh-CN',
  notAfter?: string
) {
  const cfg = config();
  if (!cfg) return false;
  const [account] = await db.execute<{ email: string; slug: string }>(
    sql`SELECT email,slug FROM accounts JOIN tenants USING(tenant) WHERE tenant=${tenant} AND buyer=${buyer}`
  );
  if (account.email.endsWith('@guest.invalid')) return false;
  return enqueue(db, tenant, buyer, account, kind, code, lang, cfg, notAfter);
}
export async function sendGuestCode(
  db: Db,
  tenant: string,
  account: { email: string; slug: string },
  code: string,
  lang: string,
  mailbox = false
) {
  const cfg = config();
  if (!cfg) throw new Error('未配置邮件');
  await enqueue(db, tenant, null, account, 'guest', code, lang, cfg, undefined, mailbox);
}
async function enqueue(
  db: Db,
  tenant: string,
  buyer: string | null,
  account: { email: string; slug: string },
  kind: Kind | 'guest',
  code: string,
  lang: string,
  cfg: NonNullable<ReturnType<typeof config>>,
  notAfter?: string,
  mailbox = false
) {
  const message = Object.hasOwn(text, lang) ? text[lang as keyof typeof text] : text['zh-CN'];
  const id = randomUUID();
  const branding = z
    .record(
      z.string(),
      z.strictObject({
        sender: z.email().optional(),
        subject: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .regex(/^[^\r\n]+$/)
          .optional(),
        footer: z.string().max(400).optional(),
      })
    )
    .parse(JSON.parse(process.env.MAIL_BRANDS || '{}'))[account.slug];
  const data = JSON.stringify({
    from: branding?.sender ?? cfg.from,
    to: [account.email],
    subject: branding?.subject ?? `AcctHub · ${account.slug}`,
    text: [mailbox ? message.mailbox : message[kind], code, branding?.footer]
      .filter((v) => v !== undefined)
      .join('\n'),
  });
  await db.transaction(async (tx) => {
    using keys = keysFor('mail');
    const { version, key } = await writeKey(tx, 'mail', tenant, keys);
    const sealed = encrypt(key, `${id}:${tenant}:${buyer}`, data);
    await tx.execute(sql`INSERT INTO mail_outbox(id,tenant,buyer,kind,sealed,key_version,expires_at)
 VALUES(${id},${tenant},${buyer},${kind},${sealed},${version},least(${notAfter ?? null}::timestamptz,clock_timestamp()+CASE WHEN ${kind}::text in ('reset','guest') THEN interval '15 minutes' ELSE interval '12 hours' END))`);
  });
  return id;
}
export async function cancelReset(db: Db, { tenant, buyer }: Subject) {
  await db.execute(sql`DELETE FROM password_resets WHERE tenant=${tenant} AND buyer=${buyer}`);
  await db.execute(
    sql`UPDATE mail_outbox SET sealed=NULL,status='dead' WHERE tenant=${tenant} AND buyer=${buyer} AND kind='reset' AND status IN ('ready','leased')`
  );
}
export async function drainMail(db: Db, tenant?: string) {
  const cfg = config();
  if (!cfg) return;
  await db.execute(
    sql`UPDATE mail_outbox SET status='dead',sealed=NULL WHERE (${tenant ?? null}::uuid IS NULL OR tenant=${tenant ?? null}) AND status IN ('ready','leased') AND (expires_at<=now() OR (attempts>=6 AND due_at<=now()))`
  );
  const rows = await db.execute<{
    tenant: string;
    buyer: string | null;
    id: string;
    sealed: string;
    attempts: number;
    key_version: number;
    kind: string;
  }>(sql`
 UPDATE mail_outbox SET status='leased',attempts=attempts+1,due_at=clock_timestamp()+interval '90 seconds'
 WHERE id IN (SELECT id FROM mail_outbox WHERE (${tenant ?? null}::uuid IS NULL OR tenant=${tenant ?? null}) AND status IN ('ready','leased') AND due_at<=now() AND expires_at>now() AND attempts<6 and key_version in (${sql.join(
   [...cfg.versions].map((v) => sql`${v}`),
   sql`,`
 )})
 ORDER BY due_at,id LIMIT 4 FOR UPDATE SKIP LOCKED) RETURNING id,tenant,buyer,sealed,attempts,key_version,kind`);
  await Promise.all(
    rows.map(async (row) => {
      if (row.kind === 'expiry') {
        // 续费重置 notified_at，重排后 notice_id 改变。失效的密文不再解密。
        const eligible = await db.execute(sql`WITH lease AS (
          SELECT m.id, m.expires_at>clock_timestamp() AND EXISTS(
          SELECT 1 FROM seat_terms s JOIN accounts a ON a.tenant=s.tenant AND a.buyer=m.buyer
          WHERE s.tenant=m.tenant AND s.notice_id=m.id AND s.notified_at IS NOT NULL
            AND s.expires_at>clock_timestamp() AND a.notice_hours>0 AND NOT a.suspended
            AND NOT EXISTS(SELECT 1 FROM order_reversals r WHERE r.tenant=s.tenant AND r.order_id=s.order_id)
        ) AS valid FROM mail_outbox m
          WHERE m.id=${row.id} AND m.status='leased' AND m.attempts=${row.attempts} FOR UPDATE
        ), cancelled AS (
          UPDATE mail_outbox SET status='cancelled',sealed=NULL WHERE id IN (SELECT id FROM lease WHERE NOT valid)
        ) SELECT id FROM lease WHERE valid`);
        if (!eligible.length) return;
      }
      let body: string;
      try {
        body = decryptVersion('mail', row.key_version, `${row.id}:${row.tenant}:${row.buyer}`, row.sealed);
      } catch {
        // 临时密钥配置不一致不能消耗外部投递次数，也不能清空密文。
        await db.execute(sql`UPDATE mail_outbox SET status='ready',attempts=attempts-1,due_at=clock_timestamp()+interval '5 minutes'
 WHERE id=${row.id} AND status='leased' AND attempts=${row.attempts}`);
        return;
      }
      let sent = false;
      try {
        const response = await fetch(cfg.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.api}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': row.id,
          },
          body,
          signal: AbortSignal.timeout(10000),
          redirect: 'error',
        });
        sent = response.ok && z.object({ id: z.string().min(1) }).safeParse(await response.json()).success;
      } catch {
        /* 供应商未确认时，保留原幂等键并延迟重试。 */
      }
      const state = sent ? 'sent' : row.attempts >= 6 ? 'dead' : 'ready';
      await db.execute(sql`UPDATE mail_outbox SET status=${state},sealed=CASE WHEN ${state}::text='ready' THEN sealed END,
 due_at=clock_timestamp()+interval '5 seconds'*power(2,attempts)
 WHERE id=${row.id} AND status='leased' AND attempts=${row.attempts}`);
    })
  );
}
