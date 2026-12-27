import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const labels: Record<string, string[]> = {
  'zh-CN': [
    '卡密密钥轮换',
    '当前版本',
    '待重加密',
    '启用版本',
    '继续轮换',
    '请先将新密钥部署到所有实例。切换立即生效，处理完成前须保留旧密钥。',
  ],
  'zh-TW': [
    '卡密金鑰輪替',
    '目前版本',
    '待重新加密',
    '啟用版本',
    '繼續輪替',
    '請先將新金鑰部署至所有實例。切換立即生效，處理完成前須保留舊金鑰。',
  ],
  en: [
    'Card key rotation',
    'Current version',
    'Remaining',
    'Activate version',
    'Resume rotation',
    'Deploy keys on all replicas first. The switch is immediate. Keep old keys until completion.',
  ],
  ja: [
    'カード鍵の更新',
    '現行バージョン',
    '未処理',
    '有効化',
    '更新を再開',
    '全サーバーに新しい鍵を配置してください。即時切替のため完了まで古い鍵も必要です。',
  ],
  ko: [
    '카드 키 교체',
    '현재 버전',
    '남은 건수',
    '버전 활성화',
    '교체 계속',
    '모든 서버에 키를 먼저 배포하세요. 즉시 전환되며 완료 전까지 이전 키도 필요합니다.',
  ],
};
const state = z.object({ version: z.number(), remaining: z.string() });
const names: Record<string, string[]> = {
  'zh-CN': ['验证器密钥轮换', '邮件密钥轮换', '未配置'],
  'zh-TW': ['驗證器金鑰輪替', '郵件金鑰輪替', '未設定'],
  en: ['Authenticator key rotation', 'Mail key rotation', 'Not configured'],
  ja: ['認証用鍵の更新', 'メール鍵の更新', '未設定'],
  ko: ['인증 키 교체', '메일 키 교체', '미설정'],
};
type Options = Props & { lang: string };
export function Rotation(props: Options) {
  return (
    <>
      {(['card', 'mfa', 'mail'] as const).map((scope) => (
        <KeyPanel key={scope} scope={scope} {...props} />
      ))}
    </>
  );
}
function KeyPanel({ session, t, lang, scope }: Options & { scope: 'card' | 'mfa' | 'mail' }) {
  const [mfa, mail, disabled] = names[lang] ?? names.en;
  const [title, current, left, start, more, help] = labels[lang] ?? labels.en;
  const path = `/manage/${scope}-keys`;
  const client = useQueryClient();
  const [opened, setOpened] = useState(false);
  const q = useQuery({
    queryKey: ['rotation', path],
    enabled: opened,
    queryFn: ({ signal }) => api(state.extend({ available: z.array(z.number()) }), session, path, { signal }),
    retry: false,
  });
  const stop = useRef(false);
  const [leftCount, setLeft] = useState<string>();
  useEffect(
    () => () => {
      stop.current = true;
    },
    []
  );
  const change = useMutation({
    mutationFn: async (input: { version: number; next: number }) => {
      stop.current = false;
      setLeft(undefined);
      let previous: string | undefined;
      let version = input.version;
      while (!stop.current) {
        const result = await api(state, session, path, post({ version, next: input.next }));
        setLeft(result.remaining);
        if (result.remaining === '0' || previous === result.remaining) break;
        version = result.version;
        previous = result.remaining;
      }
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['rotation', path] }),
  });
  const d = q.data;
  return (
    <details onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>{{ card: title, mfa, mail }[scope]}</summary>
      {q.isPending && <p role="status">{t.busy}</p>}
      <p>{q.data?.version === 0 ? disabled : help}</p>
      {q.error ? (
        <p role="alert">
          {t[issue(q.error)]}
          <button type="button" disabled={q.isFetching} onClick={() => void q.refetch()}>
            {t.retry}
          </button>
        </p>
      ) : (
        d &&
        d.version > 0 && (
          <>
            <p>
              {current} · {d.version} / {left} · {change.isPending ? (leftCount ?? d.remaining) : d.remaining}
            </p>
            {(d.remaining === '0' ? d.available : [d.version]).map((next) => (
              <button
                key={next}
                type="button"
                disabled={change.isPending || q.isFetching}
                onClick={() => change.mutate({ version: d.version, next })}
              >
                {next === d.version ? more : `${start} ${next}`}
              </button>
            ))}
            {change.isPending && (
              <button
                type="button"
                onClick={() => {
                  stop.current = true;
                }}
              >
                {t.cancel}
              </button>
            )}
            {change.error && <Notice t={t} result={change} />}
          </>
        )
      )}
    </details>
  );
}
