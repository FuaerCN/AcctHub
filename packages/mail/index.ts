import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
type Kind = 'registered' | 'changed' | 'reset';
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
    registered: '账号已注册',
    changed: '账号密码已修改，所有会话已退出。',
    reset: '请在15分钟内输入以下一次性找回码。如非本人操作，请忽略。',
  },
  'zh-TW': {
    registered: '帳號已註冊',
    changed: '密碼已修改，所有裝置已登出。',
    reset: '請在15分鐘內輸入以下一次性重設碼。如非本人操作，請忽略。',
  },
  en: {
    registered: 'Account registered',
    changed: 'Password changed. All sessions signed out.',
    reset: 'Enter this one-time reset code within 15 minutes. Ignore if not requested.',
  },
  ja: {
    registered: 'アカウント登録完了',
    changed: 'パスワード変更済み。全端末からログアウトしました。',
    reset: '15分以内に再設定コードを入力してください。心当たりがない場合は無視してください。',
  },
  ko: {
    registered: '계정 등록 완료',
    changed: '비밀번호가 변경되고 모든 세션이 종료되었습니다.',
    reset: '15분 안에 일회용 재설정 코드를 입력하세요. 요청하지 않았다면 무시하세요.',
  },
};
export async function notify(db: Db, { tenant, buyer }: Subject, kind: Kind, code = '', lang = 'zh-CN') {
  const cfg = config();
  if (!cfg) return;
  const [account] = await db.execute<{ email: string; slug: string }>(
    sql`SELECT email,slug FROM accounts JOIN tenants USING(tenant) WHERE tenant=${tenant} AND buyer=${buyer}`
  );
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
 VALUES(${id},${tenant},${buyer},${kind},${sealed},clock_timestamp()+CASE WHEN ${kind}::text='reset' THEN interval '15 minutes' ELSE interval '12 hours' END)`);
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
  const rows = await db.execute<Subject & { id: string; sealed: string; attempts: number }>(sql`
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
