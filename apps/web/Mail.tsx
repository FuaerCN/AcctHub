import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { post, type Text } from './fields';
import { api, issue } from './shop';

type Copy = {
  title: string;
  send: string;
  hint: string;
  otp: string;
  reset: string;
  submit: string;
  upgrade: string;
  keep: string;
};
const copy: Record<string, Copy> = {
  'zh-CN': {
    title: '忘记密码？',
    upgrade: '升级为正式账号',
    keep: '用下单邮箱收取找回码并设置密码。订单、余额和已购权益都会保留。升级后所有设备将退出，请用邮箱和密码重新登录。',
    send: '发送找回码',
    hint: '如果账号存在，邮件将发至注册邮箱。找回码有效期为15分钟。',
    otp: '若已启用两步验证，请填写动态验证码或恢复码',
    reset: '邮件找回码',
    submit: '重设密码',
  },
  'zh-TW': {
    title: '忘記密碼？',
    upgrade: '升級為正式帳號',
    keep: '用下單信箱接收重設碼並設定密碼。訂單、餘額與已購權益都會保留。升級後所有裝置將登出，請用信箱與密碼重新登入。',
    send: '傳送重設碼',
    hint: '若帳號存在，將寄信至註冊信箱。重設碼有效期為15分鐘。',
    otp: '若已啟用兩步驗證，請填寫動態驗證碼或復原碼',
    reset: '信箱重設碼',
    submit: '重設密碼',
  },
  en: {
    title: 'Forgot password?',
    upgrade: 'Upgrade guest account',
    keep: 'Use the reset code sent to your checkout email to set a password. You keep your orders, balance and purchases. All devices will sign out. Sign back in with your email and password.',
    send: 'Send reset code',
    hint: 'If this account exists, a code valid for 15 minutes will arrive by email.',
    otp: 'Authenticator or recovery code if enabled',
    reset: 'Email reset code',
    submit: 'Reset password',
  },
  ja: {
    title: 'パスワードをお忘れですか？',
    upgrade: '会員登録に切り替える',
    keep: '購入時のメールに届くコードでパスワードを設定します。注文履歴・残高・購入済みの権利は引き継がれます。すべての端末がログアウトしますので、メールとパスワードで再度ログインしてください。',
    send: 'コードを送信',
    hint: '該当するアカウントに15分間有効なコードを送信します。',
    otp: '2段階認証が有効な場合は認証または復旧コード',
    reset: 'メールのコード',
    submit: '再設定',
  },
  ko: {
    title: '비밀번호 찾기',
    upgrade: '회원으로 전환',
    keep: '구매 이메일로 받은 코드로 비밀번호를 설정하세요. 주문과 잔액, 구매한 권리는 유지됩니다. 모든 기기에서 로그아웃되므로 이메일과 비밀번호로 다시 로그인하세요.',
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
      <summary>{upgrade ? w.upgrade : w.title}</summary>
      {upgrade && <p>{w.keep}</p>}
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
                <input
                  name="reset"
                  required
                  spellCheck={false}
                  autoComplete="one-time-code"
                  pattern="[a-fA-F0-9]{32}"
                  maxLength={32}
                />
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
            {send.isSuccess ? (upgrade ? w.upgrade : w.submit) : w.send}
          </button>
        </form>
      )}
    </details>
  );
}
