import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { post, type Text } from './fields';
import { api, issue } from './shop';

const words: Record<string, string[]> = {
  'zh-CN': [
    '游客购买',
    '发送登录码',
    '邮箱登录码',
    '新游客无需设置密码。使用同一邮箱查单，已有密码的账号请直接登录。',
    '请在 15 分钟内输入邮件中的登录码。',
    '更换邮箱或重发',
    '找回游客订单',
    '请使用原店铺和下单邮箱。若有游客账号，就会收到登录码。已升级的账号请用密码登录。',
  ],
  'zh-TW': [
    '訪客購買',
    '傳送登入碼',
    '信箱登入碼',
    '訪客不需設定密碼。使用同一信箱查單，已有密碼請直接登入。',
    '請在 15 分鐘內輸入信件中的登入碼。',
    '更換信箱或重發',
    '找回訪客訂單',
    '請使用原商店與下單信箱。若有訪客帳號，就會收到登入碼。已升級請用密碼登入。',
  ],
  en: [
    'Guest checkout',
    'Send code',
    'Email code',
    'No password needed. Return with the same email to see orders. Already have a password? Sign in above.',
    'Enter the code from your email within 15 minutes.',
    'Change email or resend',
    'Recover guest orders',
    'Use the original store and checkout email. Existing guests will receive a code. Upgraded accounts should sign in with a password.',
  ],
  ja: [
    'ゲスト購入',
    'コード送信',
    'メールのコード',
    'パスワード不要。同じメールで注文を確認できます。既存のパスワードがある場合はログインしてください。',
    '15分以内にメールのコードを入力してください。',
    'メール変更・再送',
    'ゲスト注文を確認',
    '購入時の店舗とメールをご利用ください。ゲスト登録済みの場合はコードが届きます。移行後はパスワードでログインしてください。',
  ],
  ko: [
    '비회원 구매',
    '코드 전송',
    '이메일 코드',
    '비밀번호 없이 같은 이메일로 주문을 조회합니다. 비밀번호가 있으면 로그인하세요.',
    '15분 이내에 이메일 코드를 입력하세요.',
    '이메일 변경 또는 재전송',
    '비회원 주문 조회',
    '구매한 상점과 이메일을 이용하세요. 기존 비회원에게 코드를 보냅니다. 전환 후에는 비밀번호로 로그인하세요.',
  ],
};
export function Guest({
  t,
  lang,
  slug,
  enter,
}: {
  t: Text;
  lang: string;
  slug: string;
  enter: (token: string, recover: boolean) => void;
}) {
  const config = useQuery({
    queryKey: ['mail'],
    queryFn: () => api(z.object({ enabled: z.boolean() }), '', '/auth/mail'),
  });
  const [email, setEmail] = useState('');
  const [recover, setRecover] = useState(false);
  const [title, send, code, hint, check, reset, history, help] = words[lang] ?? words.en;
  const action = useMutation({
    mutationFn: (form: FormData) =>
      api(
        z.union([z.object({ ok: z.literal(true) }), z.object({ token: z.string().length(64) })]),
        '',
        '/auth/guest',
        post({ slug, lang, recover, email: email || form.get('email'), code: form.get('code') ?? undefined })
      ),
    onSuccess: (result, form) => {
      if ('token' in result) enter(result.token, recover);
      else setEmail(String(form.get('email')));
    },
  });
  if (!config.data?.enabled) return null;
  return (
    <details>
      <summary>
        <span>{title}</span> · {history}
      </summary>
      <b>
        {t.slug} · {slug}
      </b>
      {!email && (
        <div className="switch">
          {[false, true].map((mode) => (
            <button
              key={String(mode)}
              type="button"
              aria-pressed={mode === recover}
              disabled={action.isPending}
              onClick={() => {
                action.reset();
                setRecover(mode);
              }}
            >
              {mode ? history : t.buy}
            </button>
          ))}
        </div>
      )}
      <p>{recover ? help : hint}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          action.mutate(new FormData(e.currentTarget));
        }}
      >
        {email ? (
          <>
            <p>
              {email} · {check}
            </p>
            <label>
              {code}
              <input
                key="code"
                name="code"
                required
                maxLength={24}
                pattern="[a-fA-F0-9]{24}"
                spellCheck={false}
                autoComplete="one-time-code"
              />
            </label>
            <button
              type="button"
              disabled={action.isPending}
              className="plain"
              onClick={() => {
                action.reset();
                setEmail('');
              }}
            >
              {reset}
            </button>
          </>
        ) : (
          <label>
            {t.email}
            <input key="email" type="email" name="email" autoComplete="email" required />
          </label>
        )}
        {action.error && <p role="alert">{t[issue(action.error)]}</p>}
        <button type="submit" disabled={action.isPending}>
          {email ? (recover ? history : t.login) : send}
        </button>
      </form>
    </details>
  );
}
