import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { askDecision } from './decision';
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
const periods: Record<string, string[]> = {
  'zh-CN': [
    '期末检查',
    '起始日',
    '截止日（不含）',
    '确认关账',
    '关账后不能回填或重开，继续吗？',
    '检查通过',
    '已关账',
    '未通过',
    '缺日结单',
    '重新核对',
    '账务异常',
    '利润（分）',
    '首期须覆盖首笔入账，此后连续结算。每期最多 366 天。',
  ],
  'zh-TW': [
    '期末檢查',
    '起始日',
    '截止日（不含）',
    '確認關帳',
    '關帳後不能補記或重開，繼續嗎？',
    '檢查通過',
    '已關帳',
    '未通過',
    '缺日結單',
    '重新核對',
    '帳務異常',
    '利潤（分）',
    '首期須涵蓋首筆入帳，此後連續結算。每期最多 366 天。',
  ],
  en: [
    'Period check',
    'Start',
    'End (exclusive)',
    'Close period',
    'Closing is final. No backdating or reopening. Continue?',
    'Ready',
    'Closed',
    'Blocked',
    'Missing statement',
    'Recheck',
    'Ledger issues',
    'Profit (CNY cents)',
    'Include the first posting in the first period. No gaps. Up to 366 days.',
  ],
  ja: [
    '期末確認',
    '開始日',
    '終了日（含まない）',
    '締める',
    '締め後の遡及記帳や再開はできません。続行しますか？',
    '確認済み',
    '締め済み',
    '未解決',
    '明細なし',
    '再照合',
    '帳簿の異常',
    '利益（人民元の分）',
    '初回は最初の記帳日を含め、以降は連続して指定してください。最大366日です。',
  ],
  ko: [
    '기말 검사',
    '시작일',
    '종료일 (미포함)',
    '마감',
    '마감 후 소급 입력과 재개가 불가능합니다. 계속하시겠습니까?',
    '확인 완료',
    '마감됨',
    '차단됨',
    '명세서 없음',
    '재확인',
    '원장 오류',
    '이익 (위안화 펀)',
    '첫 기간에 첫 기장을 포함하고 이후 연속으로 지정하세요. 최대 366일입니다.',
  ],
};
const outcome = z.enum(['ready', 'blocked', 'closed']);
const path = '/finance/statements';
const payload = z.object({
  tenant: z.uuid(),
  through: z.string().nullable(),
  first: z.string().nullable(),
  checks: z.array(
    z.object({
      id: z.uuid(),
      actor: z.uuid(),
      at: z.string(),
      from: z.string(),
      to: z.string(),
      outcome,
      issues: z.number(),
      totals: z.object({ profit: z.string() }),
      evidence: z.object({
        count: z.number(),
        days: z.array(
          z.object({
            channel: z.string(),
            day: z.string(),
            status: z.enum(['ok', 'missing', 'stale', 'mismatch']),
          })
        ),
      }),
    })
  ),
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
  const [
    review,
    start,
    end,
    finalize,
    warning,
    ready,
    closed,
    blocked,
    missing,
    stale,
    ledger,
    profit,
    hint,
  ] = periods[lang] ?? periods.en;
  const [since, setSince] = useState('');
  const [to, setTo] = useState('');
  const from = q.data?.through || since || q.data?.first || '';
  const valid =
    from &&
    to > from &&
    Date.parse(to) - Date.parse(from) <= 366 * 86400000 &&
    to <= new Date().toISOString().slice(0, 10);
  const periodCheck = useMutation({
    mutationFn: (close: boolean) =>
      api(
        z.object({ id: z.uuid(), outcome, issues: z.number() }),
        session,
        `${path}/period`,
        post({ from, to, close })
      ),
    onSettled: () => q.refetch(),
  });
  const latest = q.data?.checks[0];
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
      {q.data && (
        <section>
          <h3>{review} · UTC</h3>
          <p>{hint}</p>
          <label>
            {start}
            <input
              type="date"
              value={from}
              readOnly={!!q.data.through}
              onChange={(e) => setSince(e.target.value)}
            />
          </label>
          <label>
            {end}
            <input
              type="date"
              value={to}
              max={new Date().toISOString().slice(0, 10)}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={!valid || periodCheck.isPending}
            onClick={() => periodCheck.mutate(false)}
          >
            {review}
          </button>
          <button
            type="button"
            disabled={
              !valid ||
              periodCheck.isPending ||
              latest?.outcome !== 'ready' ||
              latest.from !== from ||
              latest.to !== to
            }
            onClick={async () => {
              if (await askDecision(`${from} – ${to} UTC\n${warning}`)) periodCheck.mutate(true);
            }}
          >
            {finalize}
          </button>
          {periodCheck.error && <p role="alert">{t[issue(periodCheck.error)]}</p>}
          {q.data.checks.map((r) => (
            <article key={r.id}>
              <strong>
                [{r.from}, {r.to}) · {{ ready, blocked, closed }[r.outcome]}
              </strong>
              <small>
                {r.at} · {r.actor}
              </small>
              <p>
                {profit} {r.totals.profit} · {ledger} {r.evidence.count} · {issues} {r.issues}
              </p>
              {r.evidence.days
                .filter((d) => d.status !== 'ok')
                .map((d) => (
                  <p key={`${d.day}-${d.channel}`}>
                    {d.day} · {d.channel} · {{ missing, stale, mismatch: issues, ok: ready }[d.status]}
                  </p>
                ))}
            </article>
          ))}
        </section>
      )}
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
