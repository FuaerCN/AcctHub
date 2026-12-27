import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { z } from 'zod';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

type Words = {
  title: string;
  code: string;
  setup: string;
  scan: string;
  off: string;
  save: string;
  remaining: string;
  sessions: string;
  current: string;
  revoke: string;
  disabled: string;
  wait: string;
};
const words: Record<string, Words> = {
  'zh-CN': {
    title: '两步验证',
    code: '动态验证码或一次性恢复码',
    setup: '绑定验证器',
    scan: '请在十分钟内用验证器扫描，输入六位验证码。绑定后其他设备将退出。',
    off: '关闭两步验证',
    save: '请立即离线保存以下一次性恢复码，仅显示一次。',
    remaining: '剩余恢复码',
    sessions: '登录会话',
    current: '本次登录',
    revoke: '退出该会话',
    disabled: '本站未配置验证器绑定。',
    wait: '每个动态验证码只能使用一次，请等待下一个验证码。',
  },
  'zh-TW': {
    title: '兩步驗證',
    code: '動態驗證碼或一次性復原碼',
    setup: '綁定驗證器',
    scan: '請在十分鐘內用驗證器掃描，輸入六位驗證碼。綁定後其他裝置將登出。',
    off: '關閉兩步驗證',
    save: '請立即離線儲存以下一次性復原碼，只顯示一次。',
    remaining: '剩餘復原碼',
    sessions: '登入工作階段',
    current: '本次登入',
    revoke: '登出此工作階段',
    disabled: '本站未設定驗證器綁定。',
    wait: '每個動態驗證碼只能使用一次，請等待下一個驗證碼。',
  },
  en: {
    title: 'Two-step verification',
    code: 'Authenticator or recovery code',
    setup: 'Set up authenticator',
    scan: 'Scan in your authenticator within ten minutes and enter the six digits. This signs out other sessions.',
    off: 'Disable two-step verification',
    save: 'Save these one-time recovery codes offline now. They are shown only once.',
    remaining: 'Recovery codes left',
    sessions: 'Sessions',
    current: 'Current session',
    revoke: 'Sign out session',
    disabled: 'Authenticator setup is unavailable.',
    wait: 'Each code works once. Wait for the next code if needed.',
  },
  ja: {
    title: '2段階認証',
    code: '認証コードまたは復旧コード',
    setup: '認証アプリを設定',
    scan: '10分以内にアプリでスキャンし6桁を入力してください。他の端末はログアウトします。',
    off: '2段階認証を解除',
    save: '復旧コードをオフラインで保存してください。表示は一度のみです。',
    remaining: '残りの復旧コード',
    sessions: 'セッション',
    current: '現在のセッション',
    revoke: 'ログアウト',
    disabled: '認証アプリは設定できません。',
    wait: '同じコードは一度しか使用できません。次のコードをお待ちください。',
  },
  ko: {
    title: '2단계 인증',
    code: '인증 앱 코드 또는 복구 코드',
    setup: '인증 앱 연결',
    scan: '10분 안에 인증 앱으로 스캔하고 6자리 코드를 입력하세요. 다른 기기는 로그아웃됩니다.',
    off: '2단계 인증 해제',
    save: '일회용 복구 코드를 즉시 오프라인에 저장하세요. 한 번만 표시됩니다.',
    remaining: '남은 복구 코드',
    sessions: '로그인 세션',
    current: '현재 세션',
    revoke: '세션 종료',
    disabled: '인증 앱 연결이 설정되지 않았습니다.',
    wait: '코드는 한 번만 사용할 수 있습니다. 다음 코드를 기다려 주세요.',
  },
};
const schema = z.object({
  enabled: z.boolean(),
  available: z.boolean(),
  remaining: z.int(),
  sessions: z.array(
    z.object({ id: z.uuid(), issued: z.string(), expires: z.string(), current: z.boolean() })
  ),
});
export function useSecurity(session: string) {
  return useQuery({
    queryKey: ['security'],
    queryFn: ({ signal }) => api(schema, session, '/auth/security', { signal }),
  });
}
export function Code({ lang }: { lang: string }) {
  const w = words[lang] ?? words.en;
  return (
    <label>
      {w.code}
      <input name="code" autoComplete="one-time-code" required maxLength={32} spellCheck={false} />
      <small>{w.wait}</small>
    </label>
  );
}
export function Security({ session, t, lang, guest }: Props & { lang: string; guest?: boolean }) {
  const w = words[lang] ?? words.en;
  const status = useSecurity(session);
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['security'] });
  const start = useMutation({
    gcTime: 0,
    mutationFn: async (form: FormData) => {
      const { uri } = await api(
        z.object({ uri: z.string() }),
        session,
        '/auth/mfa/start',
        post(Object.fromEntries(form))
      );
      return QRCode.toDataURL(uri, { width: 220, margin: 2 });
    },
  });
  const confirm = useMutation({
    gcTime: 0,
    mutationFn: (form: FormData) =>
      api(
        z.object({ codes: z.array(z.string()) }),
        session,
        '/auth/mfa/confirm',
        post(Object.fromEntries(form))
      ),
    onSuccess: () => {
      start.reset();
      return refresh();
    },
  });
  const off = useMutation({
    gcTime: 0,
    mutationFn: (form: FormData) =>
      api(z.object({ ok: z.literal(true) }), session, '/auth/mfa/disable', post(Object.fromEntries(form))),
    onSuccess: () => {
      confirm.reset();
      return refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(z.object({ ok: z.literal(true) }), session, `/auth/sessions/${id}`, { method: 'DELETE' }),
    onSettled: refresh,
  });
  const data = status.data;
  if (status.error)
    return (
      <article>
        <p role="alert">{t[issue(status.error)]}</p>
        <button type="button" onClick={refresh}>
          {t.retry}
        </button>
      </article>
    );
  if (!data) return <p>{t.busy}</p>;
  const enabled = data.enabled;
  const setup = enabled ? off : start;
  return (
    <>
      {!guest && (
        <article className="narrow">
          <h2>{w.title}</h2>
          {enabled && (
            <b>
              {w.remaining} · {data.remaining}
            </b>
          )}
          {confirm.data && (
            <div>
              <p>{w.save}</p>
              <pre style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', userSelect: 'all' }}>
                {confirm.data.codes.join('\n')}
              </pre>
              <button type="button" onClick={() => confirm.reset()}>
                {t.hide}
              </button>
            </div>
          )}
          {!enabled && !data.available ? (
            <p>{w.disabled}</p>
          ) : !enabled && start.data ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                confirm.mutate(new FormData(e.currentTarget));
              }}
            >
              <img alt={w.setup} src={start.data} width={220} height={220} />
              <label>
                {w.scan}
                <input
                  name="code"
                  required
                  pattern="[0-9]{6}"
                  inputMode="numeric"
                  maxLength={6}
                  autoComplete="one-time-code"
                />
              </label>
              <Notice t={t} result={confirm} />
              <button disabled={confirm.isPending} type="submit">
                {w.setup}
              </button>
              <button
                type="button"
                className="plain"
                onClick={() => {
                  start.reset();
                  confirm.reset();
                }}
                disabled={confirm.isPending}
              >
                {t.cancel}
              </button>
            </form>
          ) : (
            <details>
              <summary>{enabled ? w.off : w.setup}</summary>
              <form
                key={String(enabled)}
                onSubmit={(e) => {
                  e.preventDefault();
                  setup.mutate(new FormData(e.currentTarget));
                  e.currentTarget.reset();
                }}
              >
                <label>
                  {t.currentPassword}
                  <input name="password" type="password" autoComplete="current-password" required />
                </label>
                {enabled && <Code lang={lang} />}
                <Notice t={t} result={setup} />
                <button disabled={setup.isPending} type="submit">
                  {enabled ? w.off : w.setup}
                </button>
              </form>
            </details>
          )}
        </article>
      )}
      <article className="narrow">
        <h2>{w.sessions}</h2>
        {data.sessions.map((s) => (
          <div className="between" key={s.id}>
            <small>
              {new Date(s.issued).toLocaleString(lang)} · {s.id.slice(-6)}
            </small>
            {s.current ? (
              <b>{w.current}</b>
            ) : (
              <button
                type="button"
                className="plain"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(s.id)}
              >
                {w.revoke}
              </button>
            )}
          </div>
        ))}
        <Notice t={t} result={revoke} />
      </article>
    </>
  );
}
