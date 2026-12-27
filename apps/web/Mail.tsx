import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { post, type Text } from './fields';
import { api, issue } from './shop';

type Copy = { title: string; send: string; hint: string; otp: string; reset: string; submit: string };
const copy: Record<string, Copy> = {
  'zh-CN': {
    title: '忘记密码？',
    send: '发送找回码',
    hint: '如果账号存在，邮件将发至注册邮箱。找回码有效期为15分钟。',
    otp: '若已启用两步验证，请填写动态验证码或恢复码',
    reset: '邮件找回码',
    submit: '重设密码',
  },
  'zh-TW': {
    title: '忘記密碼？',
    send: '傳送重設碼',
    hint: '若帳號存在，將寄信至註冊信箱。重設碼有效期為15分鐘。',
    otp: '若已啟用兩步驗證，請填寫動態驗證碼或復原碼',
    reset: '信箱重設碼',
    submit: '重設密碼',
  },
  en: {
    title: 'Forgot password?',
    send: 'Send reset code',
    hint: 'If this account exists, a code valid for 15 minutes will arrive by email.',
    otp: 'Authenticator or recovery code if enabled',
    reset: 'Email reset code',
    submit: 'Reset password',
  },
  ja: {
    title: 'パスワードをお忘れですか？',
    send: 'コードを送信',
    hint: '該当するアカウントに15分間有効なコードを送信します。',
    otp: '2段階認証が有効な場合は認証または復旧コード',
    reset: 'メールのコード',
    submit: '再設定',
  },
  ko: {
    title: '비밀번호 찾기',
    send: '코드 전송',
    hint: '계정이 있으면 15분 동안 유효한 코드를 이메일로 전송합니다.',
    otp: '설정한 경우 인증 앱 또는 복구 코드',
    reset: '이메일 코드',
    submit: '비밀번호 재설정',
  },
};
export function Mail({
  t,
  lang,
  slug,
  upgrade,
}: {
  upgrade?: { email: string; changed: () => void };
  t: Text;
  lang: string;
  slug: string;
}) {
  const w = copy[lang] ?? copy.en;
  const config = useQuery({
    queryKey: ['mail'],
    queryFn: () => api(z.object({ enabled: z.boolean() }), '', '/auth/mail'),
  });
  const [email, setEmail] = useState(upgrade?.email ?? '');
  const ok = z.object({ ok: z.literal(true) });
  const send = useMutation({
    mutationFn: () => api(ok, '', '/auth/mail/request', post({ email, lang, slug })),
  });
  const reset = useMutation({
    gcTime: 0,
    onSuccess: () => upgrade?.changed(),
    mutationFn: (form: FormData) => {
      if (!form.get('code')) form.delete('code');
      return api(ok, '', '/auth/mail/reset', post({ email, lang, slug, ...Object.fromEntries(form) }));
    },
  });
  if (!config.data?.enabled) return null;
  const error = send.error ?? reset.error;
  return (
    <details style={{ gridColumn: '1/-1' }}>
      <summary>{upgrade ? t.newPassword : w.title}</summary>
      {reset.isSuccess ? (
        <p role="status">{t.changed}</p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!send.isSuccess) send.mutate();
            else reset.mutate(new FormData(e.currentTarget));
          }}
        >
          <b>
            {t.slug} · {slug}
          </b>
          <label>
            {t.email}
            <input
              type="email"
              required
              value={email}
              readOnly={!!upgrade}
              autoComplete="email"
              disabled={send.isSuccess || send.isPending}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          {send.isSuccess && (
            <>
              <p>{w.hint}</p>
              <label>
                {w.reset}
                <input name="reset" required spellCheck={false} autoComplete="off" maxLength={32} />
              </label>
              <label>
                {t.newPassword}
                <input
                  name="password"
                  type="password"
                  required
                  minLength={12}
                  maxLength={128}
                  autoComplete="new-password"
                />
              </label>
              {!upgrade && (
                <label>
                  {w.otp}
                  <input name="code" autoComplete="one-time-code" maxLength={32} />
                </label>
              )}
              <button
                type="button"
                className="plain"
                disabled={reset.isPending}
                onClick={() => {
                  send.reset();
                  reset.reset();
                }}
              >
                {t.cancel}
              </button>
            </>
          )}
          {error && <p role="alert">{t[issue(error)]}</p>}
          <button type="submit" disabled={send.isPending || reset.isPending}>
            {send.isSuccess ? w.submit : w.send}
          </button>
        </form>
      )}
    </details>
  );
}
