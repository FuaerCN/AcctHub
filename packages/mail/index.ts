import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
type Kind = 'registered' | 'changed' | 'reset' | 'restock' | 'expiry';
function config() {
  const key = process.env.STORE_MAIL_KEY,
    from = process.env.MAIL_FROM,
    api = process.env.RESEND_API_KEY;
  if (
    !key ||
    !/^[0-9a-f]{64}$/i.test(key) ||
    [process.env.STORE_MFA_KEY, process.env.STORE_CARD_KEY].some(
      (k) => k?.toLowerCase() === key.toLowerCase()
    ) ||
    !from ||
    !api
  )
    return null;
  return { key: Buffer.from(key, 'hex'), from, api };
}
export function enabled() {
  return !!config();
}

const text = {
  'zh-CN': {
    expiry: '您的合租席位即将到期。以下为商品、订单和到期时间（UTC）。',
    restock: '您订阅的商品已补货，库存以店铺当前显示为准。',
    guest: '游客登录码，15 分钟内有效，请勿转发。',
    registered: '账号已注册',
    changed: '账号密码已修改，所有会话已退出。',
    reset: '请在15分钟内输入以下一次性找回码。如非本人操作，请忽略。',
  },
  'zh-TW': {
    expiry: '您的合租席位即將到期。以下為商品、訂單與到期時間（UTC）。',
    restock: '您訂閱的商品已補貨，庫存以商店目前顯示為準。',
    guest: '訪客登入碼，15 分鐘內有效，請勿轉發。',
    registered: '帳號已註冊',
    changed: '密碼已修改，所有裝置已登出。',
    reset: '請在15分鐘內輸入以下一次性重設碼。如非本人操作，請忽略。',
  },
  en: {
    expiry: 'Your shared seat expires soon. Item, order and expiry time (UTC) follow.',
    restock: 'Your item is back in stock. Check the store for current availability.',
    guest: 'Guest sign-in code. Expires in 15 minutes. Do not share it.',
    registered: 'Account registered',
    changed: 'Password changed. All sessions signed out.',
    reset: 'Enter this one-time reset code within 15 minutes. Ignore if not requested.',
  },
  ja: {
    expiry: '共有席の期限が近づいています。商品、注文番号、有効期限（UTC）をご確認ください。',
    restock: 'ご希望の商品が再入荷しました。最新の在庫は店舗でご確認ください。',
    guest: 'ゲストログインコード。有効期限は15分です。共有しないでください。',
    registered: 'アカウント登録完了',
    changed: 'パスワード変更済み。全端末からログアウトしました。',
    reset: '15分以内に再設定コードを入力してください。心当たりがない場合は無視してください。',
  },
  ko: {
    expiry: '공유 좌석 이용 기간이 곧 만료됩니다. 상품, 주문 번호 및 만료 시각(UTC)을 확인하세요.',
    restock: '신청하신 상품이 재입고되었습니다. 현재 재고는 매장에서 확인하세요.',
    guest: '게스트 로그인 코드입니다. 15분간 유효하며 공유하지 마세요.',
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
  await enqueue(db, tenant, buyer, account, kind, code, lang, cfg, notAfter);
  return true;
}
export async function sendGuestCode(
  db: Db,
  tenant: string,
  account: { email: string; slug: string },
  code: string,
  lang: string
) {
  const cfg = config();
  if (!cfg) throw new Error('未配置邮件');
  await enqueue(db, tenant, null, account, 'guest', code, lang, cfg);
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
  notAfter?: string
) {
  const message = Object.hasOwn(text, lang) ? text[lang as keyof typeof text] : text['zh-CN'];
  const id = randomUUID(),
    iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cfg.key, iv);
  cipher.setAAD(Buffer.from(`${id}:${tenant}:${buyer}`));
  const data = JSON.stringify({
    from: cfg.from,
    to: [account.email],
    subject: `AcctHub · ${account.slug}`,
    text: `${message[kind]}\n${code}`,
  });
  const sealed = Buffer.concat([
    iv,
    cipher.update(data, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64');
  await db.execute(sql`INSERT INTO mail_outbox(id,tenant,buyer,kind,sealed,expires_at)
 VALUES(${id},${tenant},${buyer},${kind},${sealed},least(${notAfter ?? null}::timestamptz,clock_timestamp()+CASE WHEN ${kind}::text in ('reset','guest') THEN interval '15 minutes' ELSE interval '12 hours' END))`);
}
export async function cancelReset(db: Db, { tenant, buyer }: Subject) {
  await db.execute(sql`DELETE FROM password_resets WHERE tenant=${tenant} AND buyer=${buyer}`);
  await db.execute(
    sql`UPDATE mail_outbox SET sealed=NULL,status='dead' WHERE tenant=${tenant} AND buyer=${buyer} AND kind='reset' AND status IN ('ready','leased')`
  );
}
export async function drainMail(db: Db) {
  const cfg = config();
  if (!cfg) return;
  await db.execute(
    sql`UPDATE mail_outbox SET status='dead',sealed=NULL WHERE status IN ('ready','leased') AND (expires_at<=now() OR (attempts>=6 AND due_at<=now()))`
  );
  const rows = await db.execute<{
    tenant: string;
    buyer: string | null;
    id: string;
    sealed: string;
    attempts: number;
  }>(sql`
 UPDATE mail_outbox SET status='leased',attempts=attempts+1,due_at=clock_timestamp()+interval '90 seconds'
 WHERE id IN (SELECT id FROM mail_outbox WHERE status IN ('ready','leased') AND due_at<=now() AND expires_at>now() AND attempts<6
 ORDER BY due_at,id LIMIT 4 FOR UPDATE SKIP LOCKED) RETURNING id,tenant,buyer,sealed,attempts`);
  await Promise.all(
    rows.map(async (row) => {
      let sent = false;
      try {
        const raw = Buffer.from(row.sealed, 'base64');
        const cipher = createDecipheriv('aes-256-gcm', cfg.key, raw.subarray(0, 12));
        cipher.setAAD(Buffer.from(`${row.id}:${row.tenant}:${row.buyer}`));
        cipher.setAuthTag(raw.subarray(-16));
        const body = Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString('utf8');
        const response = await fetch('https://api.resend.com/emails', {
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
