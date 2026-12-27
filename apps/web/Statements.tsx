import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { type Props, post } from './fields';
import { api, issue } from './shop';

const labels: Record<string, string[]> = {
  'zh-CN': [
    '渠道日结核对',
    '只接受完整 UTC 日结单，最多一万行。仅核对，不调账。',
    '核对',
    '本地 / 渠道',
    '差异',
    '仅本地',
    '仅渠道',
    '金额不符',
  ],
  'zh-TW': [
    '渠道日結核對',
    '只接受完整 UTC 日結單，最多一萬行。僅核對，不調帳。',
    '核對',
    '本地 / 渠道',
    '差異',
    '僅本地',
    '僅渠道',
    '金額不符',
  ],
  en: [
    'Settlement checks',
    'Complete UTC day only, up to 10,000 entries. No funds are moved.',
    'Compare',
    'Local / Provider',
    'Differences',
    'Local only',
    'Provider only',
    'Amount differs',
  ],
  ja: [
    '日次照合',
    'UTC 日単位の全明細のみ、最大1万件。残高は変更されません。',
    '照合',
    '内部 / 外部',
    '差異',
    '内部のみ',
    '外部のみ',
    '金額不一致',
  ],
  ko: [
    '일별 대사',
    'UTC 하루 전체 내역 최대 1만 건. 잔액은 변경되지 않습니다.',
    '비교',
    '내부 / 외부',
    '차이',
    '내부만',
    '외부만',
    '금액 불일치',
  ],
};
const path = '/finance/statements';
const payload = z.object({
  tenant: z.uuid(),
  items: z.array(
    z.object({
      id: z.uuid(),
      at: z.string(),
      day: z.string(),
      channel: z.string(),
      local: z.number(),
      external: z.number(),
      issues: z.number(),
      samples: z.array(z.object({ code: z.enum(['local', 'external', 'amount']), key: z.string() })),
    })
  ),
});
export function Statements({ lang, t, session }: Props & { lang: string }) {
  const [show, setShow] = useState(false);
  const [file, setFile] = useState<File>();
  const [title, help, run, counts, issues, local, external, amount] = labels[lang] ?? labels.en;
  const q = useQuery({ queryKey: ['statements'], enabled: show, queryFn: () => api(payload, session, path) });
  const check = useMutation({
    mutationFn: async (f: File) => {
      if (f.size > 4000000) throw new Error('INVALID');
      let input: unknown;
      try {
        input = JSON.parse(await f.text());
      } catch {
        throw new Error('INVALID');
      }
      return api(z.object({ issues: z.number() }), session, path, post(input));
    },
    onSuccess: () => q.refetch(),
  });
  return (
    <details onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary>{title}</summary>
      <p>{help}</p>
      <code>{q.data?.tenant}</code>
      <input
        type="file"
        accept=".json"
        aria-label={title}
        onChange={(e) => {
          setFile(e.target.files?.[0]);
          check.reset();
        }}
        disabled={check.isPending}
      />
      <button type="button" disabled={!file || check.isPending} onClick={() => file && check.mutate(file)}>
        {run}
      </button>
      {(check.error || q.error) && <p role="alert">{t[issue(check.error ?? q.error ?? new Error())]}</p>}
      {q.data?.items.map((r) => (
        <article key={r.id}>
          <strong>
            {r.day} · {r.channel}
          </strong>
          <small>{r.at}</small>
          <p>
            {counts} · {r.local} / {r.external} · {issues} {r.issues}
          </p>
          {r.samples.map((s) => (
            <p key={s.key}>
              {{ local, external, amount }[s.code]} · <code>{s.key}</code>
            </p>
          ))}
        </article>
      ))}
    </details>
  );
}
