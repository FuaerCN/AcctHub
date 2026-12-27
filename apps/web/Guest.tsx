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
  ],
  'zh-TW': [
    '訪客購買',
    '傳送登入碼',
    '信箱登入碼',
    '訪客不需設定密碼。使用同一信箱查單，已有密碼請直接登入。',
    '請在 15 分鐘內輸入信件中的登入碼。',
    '更換信箱或重發',
  ],
  en: [
    'Guest checkout',
    'Send code',
    'Email code',
    'No password needed. Return with the same email to see orders. Already have a password? Sign in above.',
    'Enter the code from your email within 15 minutes.',
    'Change email or resend',
  ],
  ja: [
    'ゲスト購入',
    'コード送信',
    'メールのコード',
    'パスワード不要。同じメールで注文を確認できます。既存のパスワードがある場合はログインしてください。',
    '15分以内にメールのコードを入力してください。',
    'メール変更・再送',
  ],
  ko: [
    '비회원 구매',
    '코드 전송',
    '이메일 코드',
    '비밀번호 없이 같은 이메일로 주문을 조회합니다. 비밀번호가 있으면 로그인하세요.',
    '15분 이내에 이메일 코드를 입력하세요.',
    '이메일 변경 또는 재전송',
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
  enter: (token: string) => void;
}) {
  const config = useQuery({
    queryKey: ['mail'],
    queryFn: () => api(z.object({ enabled: z.boolean() }), '', '/auth/mail'),
  });
  const [email, setEmail] = useState('');
  const [title, send, code, hint, check, reset] = words[lang] ?? words.en;
  const action = useMutation({
    mutationFn: (form: FormData) =>
      api(
        z.union([z.object({ ok: z.literal(true) }), z.object({ token: z.string().length(64) })]),
        '',
        '/auth/guest',
        post({ slug, lang, email: email || form.get('email'), code: form.get('code') ?? undefined })
      ),
    onSuccess: (result, form) => {
      if ('token' in result) enter(result.token);
      else setEmail(String(form.get('email')));
    },
  });
  if (!config.data?.enabled) return null;
  return (
    <details>
      <summary>{title}</summary>
      <p>{hint}</p>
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
              <input key="code" name="code" required pattern="[a-fA-F0-9]{24}" autoComplete="one-time-code" />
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
          {email ? t.login : send}
        </button>
      </form>
    </details>
  );
}
