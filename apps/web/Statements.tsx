import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { stripeActivity, stripeMerchant } from '../../packages/contracts/stripe-activity';
import { askDecision } from './decision';
import { type Props, post } from './fields';
import { api, issue } from './shop';

const labels: Record<string, string[]> = {
  'zh-CN': [
    '渠道日结核对',
    '完整 UTC 日结 JSON 或 Stripe CSV，最多一万行。预览只读，正式核对按匹配的手续费记账。',
    '核对',
    '本地 / 渠道',
    '差异',
    '仅本地',
    '仅渠道',
    '金额不符',
  ],
  'zh-TW': [
    '渠道日結核對',
    '完整 UTC 日結 JSON 或 Stripe CSV，最多一萬行。預覽唯讀，正式核對依匹配的手續費記帳。',
    '核對',
    '本地 / 渠道',
    '差異',
    '僅本地',
    '僅渠道',
    '金額不符',
  ],
  en: [
    'Settlement checks',
    'One UTC day, JSON or Stripe CSV, up to 10,000 rows. Preview is read-only. Comparing posts matched fees.',
    'Compare',
    'Local / Provider',
    'Differences',
    'Local only',
    'Provider only',
    'Amount differs',
  ],
  ja: [
    '日次照合',
    'UTC 1日分の JSON または Stripe CSV、最大1万件。プレビューは読み取り専用です。照合で一致した手数料を計上します。',
    '照合',
    '内部 / 外部',
    '差異',
    '内部のみ',
    '外部のみ',
    '金額不一致',
  ],
  ko: [
    '일별 대사',
    'UTC 하루 전체 JSON 또는 Stripe CSV, 최대 1만 건. 미리보기는 읽기 전용이며 비교 시 일치하는 수수료가 기록됩니다.',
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
const imports: Record<string, string[]> = {
  'zh-CN': [
    'Stripe 商户账号',
    '预览差异',
    '手续费不符',
    '已确认该 UTC 日单据完整。正式核对会登记匹配的渠道手续费。',
    'Stripe 余额活动明细 CSV，仅支持单日人民币收款及退款。原始文件仅在本地解析。',
    '人民币分',
    '重复流水，请检查原始账单。',
  ],
  'zh-TW': [
    'Stripe 商戶帳號',
    '預覽差異',
    '手續費不符',
    '已確認該 UTC 日單據完整。正式核對將登記匹配的通路手續費。',
    'Stripe 餘額活動明細 CSV，限單日人民幣收款及退款。原始檔案僅在本機解析。',
    '人民幣分',
    '流水重複，請檢查原始帳單。',
  ],
  en: [
    'Stripe account',
    'Preview differences',
    'Fee differs',
    'I confirm this file covers the complete UTC day.',
    'Stripe itemized balance activity CSV, one day of CNY charges and refunds. The raw file is parsed locally.',
    'CNY cents',
    'Duplicate receipt. Check the source file.',
  ],
  ja: [
    'Stripe アカウント',
    '差異をプレビュー',
    '手数料不一致',
    'UTC 1日分がすべて含まれることを確認しました。照合時に一致した手数料が記録されます。',
    'Stripe 残高の取引明細 CSV。人民元の支払いと返金の1日分のみ。元ファイルは端末内で解析します。',
    '人民元の分',
    '取引が重複しています。元ファイルをご確認ください。',
  ],
  ko: [
    'Stripe 계정',
    '차이 미리보기',
    '수수료 불일치',
    'UTC 하루 전체 내역을 확인했습니다. 비교 시 일치하는 수수료가 기록됩니다.',
    'Stripe 잔액 활동 상세 CSV. 하루치 위안화 결제 및 환불만 지원합니다. 원본은 기기에서 처리합니다.',
    '위안화 펀',
    '중복 거래입니다. 원본을 확인하세요.',
  ],
};
const sample = z.object({
  code: z.enum(['local', 'external', 'amount', 'fee']),
  key: z.string(),
  local: z.string().nullable(),
  external: z.string().nullable(),
});
const summary = z.object({
  local: z.number(),
  external: z.number(),
  issues: z.number(),
  samples: z.array(sample),
});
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
    summary.extend({
      id: z.uuid(),
      at: z.string(),
      day: z.string(),
      channel: z.string(),
    })
  ),
});
export function Statements({ lang, t, session }: Props & { lang: string }) {
  const [show, setShow] = useState(false);
  const [file, setFile] = useState<File>();
  const [title, help, run, counts, issues, local, external, amount] = labels[lang] ?? labels.en;
  const [merchant, setMerchant] = useState('');
  const [complete, setComplete] = useState(false);
  const csv = !!file?.name.toLowerCase().endsWith('.csv');
  const [account, previewLabel, fee, confirm, guide, unit, duplicate] = imports[lang] ?? imports.en;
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
  async function normalized() {
    if (!file || !q.data || file.size > 4000000) throw new Error('INVALID');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      return csv ? stripeActivity(text, q.data.tenant, merchant) : (JSON.parse(text) as unknown);
    } catch (error) {
      if (error instanceof Error && error.message === 'DUPLICATE') throw error;
      throw new Error('INVALID');
    }
  }
  const preview = useMutation({
    mutationFn: async () => {
      const input = await normalized();
      const info = z.object({ day: z.iso.date(), channel: z.string() }).safeParse(input);
      if (!info.success) throw new Error('INVALID');
      return { ...info.data, ...(await api(summary, session, `${path}?preview=1`, post(input))) };
    },
  });
  const check = useMutation({
    mutationFn: async () => api(z.object({ issues: z.number() }), session, path, post(await normalized())),
    onSuccess: () => {
      setComplete(false);
      preview.reset();
      return q.refetch();
    },
  });
  const running = check.isPending || preview.isPending;
  const invalid = !file || !q.data || running || (csv && !stripeMerchant.safeParse(merchant).success);
  const error = check.error ?? preview.error ?? q.error;
  function reset() {
    setComplete(false);
    check.reset();
    preview.reset();
  }
  function discrepancies(r: z.infer<typeof summary>) {
    return (
      <>
        <p>
          {counts} · {r.local} / {r.external} · {issues} {r.issues}
        </p>
        {r.samples.map((s) => (
          <p key={s.code + s.key}>
            {{ local, external, amount, fee }[s.code]} · <code>{s.key}</code> · {s.local ?? '—'} /{' '}
            {s.external ?? '—'} {unit}
          </p>
        ))}
      </>
    );
  }
  return (
    <details onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary>{title}</summary>
      <p>{help}</p>
      <code>{q.data?.tenant}</code>
      <input
        type="file"
        accept=".json,.csv"
        aria-label={title}
        onChange={(e) => {
          setFile(e.target.files?.[0]);
          reset();
        }}
        disabled={running}
      />
      {csv && (
        <>
          <p>{guide}</p>
          <label>
            {account}
            <input
              type="text"
              autoComplete="off"
              value={merchant}
              maxLength={80}
              disabled={running}
              onChange={(e) => {
                setMerchant(e.target.value.trim());
                reset();
              }}
            />
          </label>
        </>
      )}
      <button type="button" disabled={invalid} onClick={() => preview.mutate()}>
        {previewLabel}
      </button>
      {preview.data && (
        <article role="status">
          <strong>
            {preview.data.day} UTC · {preview.data.channel}
          </strong>
          {discrepancies(preview.data)}
        </article>
      )}
      {csv && preview.data && (
        <label>
          <input
            type="checkbox"
            checked={complete}
            disabled={running}
            onChange={(e) => setComplete(e.target.checked)}
          />
          {confirm}
        </label>
      )}
      <button
        type="button"
        disabled={invalid || (csv && (!complete || !preview.data))}
        onClick={() => check.mutate()}
      >
        {run}
      </button>
      {error && <p role="alert">{error.message === 'DUPLICATE' ? duplicate : t[issue(error)]}</p>}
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
          {discrepancies(r)}
        </article>
      ))}
    </details>
  );
}
