import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { askDecision } from './decision';
import type { Text } from './fields';
import { post } from './fields';
import { Code } from './Security';
import { api, issue } from './shop';

type Words = {
  login: string;
  link: string;
  unlink: string;
  error: string;
  hint: string;
  finish: string;
  confirm: string;
};
const copy: Record<string, Words> = {
  'zh-CN': {
    login: '第三方登录',
    link: '绑定第三方账号',
    unlink: '解除绑定',
    error: '认证未完成，请先确认已在账号设置中绑定。',
    hint: '仅限已绑定账号，不按邮箱自动关联。',
    finish: '继续登录',
    confirm: '确认解绑并退出其他会话？',
  },
  'zh-TW': {
    login: '第三方登入',
    link: '綁定第三方帳號',
    unlink: '解除綁定',
    error: '認證未完成，請確認已在帳號設定中綁定。',
    hint: '僅限已綁定帳號，不依信箱自動關聯。',
    finish: '繼續登入',
    confirm: '確認解除綁定並登出其他裝置？',
  },
  en: {
    login: 'Sign in with OIDC',
    link: 'Link OIDC account',
    unlink: 'Unlink account',
    error: 'Authentication incomplete. Check that the account is linked.',
    hint: 'Only linked accounts can sign in. Emails are never matched automatically.',
    finish: 'Continue sign-in',
    confirm: 'Unlink and sign out other sessions?',
  },
  ja: {
    login: '外部アカウントでログイン',
    link: '外部アカウントを連携',
    unlink: '連携解除',
    error: '認証未完了。アカウント連携を確認してください。',
    hint: '連携済みのアカウントのみ。メールによる自動連携はありません。',
    finish: 'ログインを続ける',
    confirm: '連携を解除し他の端末をログアウトしますか？',
  },
  ko: {
    login: '외부 계정 로그인',
    link: '외부 계정 연결',
    unlink: '연결 해제',
    error: '인증이 완료되지 않았습니다. 계정 연결을 확인하세요.',
    hint: '연결한 계정만 사용 가능합니다. 이메일로 자동 연결하지 않습니다.',
    finish: '로그인 계속',
    confirm: '연결을 해제하고 다른 세션을 종료할까요?',
  },
};
type Props = { slug: string; lang: string; t: Text; session?: string; enter?: (token: string) => void };
export function Oidc({ slug, lang, t, session = '', enter }: Props) {
  const w = copy[lang] ?? copy.en;
  const [challenge, setChallenge] = useState(false);
  const params = new URLSearchParams(location.search);
  const result = params.get('oidc');
  const status = useQuery({
    queryKey: ['oidc', !!session],
    queryFn: ({ signal }) =>
      api(z.object({ enabled: z.boolean(), linked: z.boolean() }), session, '/oidc/status', { signal }),
  });
  const begin = useMutation({
    mutationFn: () =>
      api(
        z.object({ redirect: z.url() }),
        session,
        '/oidc/start',
        post({ slug, mode: session ? 'link' : 'login' })
      ),
    onSuccess: (r) => location.assign(r.redirect),
  });
  const unlink = useMutation({
    mutationFn: () => api(z.object({ ok: z.literal(true) }), session, '/oidc/link', { method: 'DELETE' }),
    onSuccess: () => status.refetch(),
  });
  const complete = useMutation({
    gcTime: 0,
    mutationFn: (form: FormData) =>
      api(
        z.union([z.object({ token: z.string() }), z.object({ factorRequired: z.literal(true) })]),
        '',
        '/oidc/complete',
        post(Object.fromEntries(form))
      ),
    onSuccess: (r) => {
      if ('token' in r) {
        params.delete('oidc');
        history.replaceState(null, '', `/?${params}`);
        enter?.(r.token);
      } else setChallenge(true);
    },
  });
  if (!status.data?.enabled) return null;
  const error = begin.error ?? complete.error ?? unlink.error;
  return (
    <article style={{ gridColumn: '1/-1' }}>
      <small>{w.hint}</small>
      {!session && result === 'continue' && params.get('shop') === slug && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            complete.mutate(new FormData(e.currentTarget));
          }}
        >
          {challenge && <Code lang={lang} />}
          <button type="submit" disabled={complete.isPending}>
            {w.finish}
          </button>
        </form>
      )}
      <div>
        {status.data.linked ? (
          <button
            type="button"
            disabled={unlink.isPending}
            onClick={async () => {
              if (await askDecision(w.confirm)) unlink.mutate();
            }}
          >
            {w.unlink}
          </button>
        ) : (
          <button
            type="button"
            className="plain"
            disabled={begin.isPending || !slug || complete.isPending}
            onClick={() => begin.mutate()}
          >
            {session ? w.link : w.login}
          </button>
        )}
      </div>
      {error || result === 'failed' ? (
        <p role="alert">{error && issue(error) !== 'UNAUTHORIZED' ? t[issue(error)] : w.error}</p>
      ) : null}
      {unlink.isSuccess && <p role="status">{t.saved}</p>}
    </article>
  );
}
