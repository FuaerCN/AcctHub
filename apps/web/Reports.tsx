import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Export } from './Export';
import type { Props } from './fields';
import { api, issue } from './shop';

const text = {
  'zh-CN': [
    '财务期间与巡检',
    '起始日',
    '截止日（含）',
    '自然日',
    '合计',
    '净销售额',
    '充值到账',
    '提现打款',
    '上游采购',
    '钱包退款',
    '导出 CSV',
    '最近巡检',
    '巡检结果过期或尚未生成',
    '最近十批异常',
    '按 UTC 入账日汇总，最多 366 天。净销售额已扣除撤销，钱包退款仅供核对，勿重复扣减。',
    '充值原路退款',
  ],
  'zh-TW': [
    '財務期間與巡檢',
    '起始日',
    '截止日（含）',
    '日期',
    '合計',
    '淨銷售額',
    '儲值入帳',
    '提領匯款',
    '上游採購',
    '錢包退款',
    '匯出 CSV',
    '最近巡檢',
    '巡檢結果過期或尚未產生',
    '最近十批異常',
    '按 UTC 入帳日彙總，最多 366 天。淨銷售額已扣除撤銷，錢包退款僅供核對，勿重複扣減。',
    '儲值原路退款',
  ],
  en: [
    'Financial periods and checks',
    'Start',
    'End (inclusive)',
    'Day',
    'Total',
    'Net sales',
    'Top-ups',
    'Payouts',
    'Procurement',
    'Wallet refunds',
    'Export CSV',
    'Last check',
    'Check missing or stale',
    'Last 10 exceptions',
    'Posted in UTC. Up to 366 days. Net sales already exclude reversals. Do not subtract wallet refunds again.',
    'Top-up reversals',
  ],
  ja: [
    '会計期間と照合',
    '開始日',
    '終了日（含む）',
    '日付',
    '合計',
    '純売上',
    '入金',
    '出金',
    '仕入',
    '返金',
    'CSV 出力',
    '最終確認',
    '未確認または期限切れ',
    '直近10件の異常',
    'UTC 記帳日で最大366日間。純売上は取消分を控除済みです。返金を重複して差し引かないでください。',
    '入金払戻し',
  ],
  ko: [
    '회계 기간 및 점검',
    '시작일',
    '종료일 포함',
    '날짜',
    '합계',
    '순매출',
    '충전',
    '출금',
    '매입',
    '지갑 환불',
    'CSV 내보내기',
    '최근 점검',
    '점검 대기 또는 만료',
    '최근 이상 내역 10건',
    'UTC 기록일 기준 최대 366일. 순매출은 취소분을 제외하므로 환불을 다시 차감하지 마세요.',
    '충전 환불',
  ],
};
const fields = [
  'sales',
  'tierIncome',
  'feeIncome',
  'cost',
  'commission',
  'profit',
  'topups',
  'payouts',
  'procurement',
  'refunds',
  'returns',
] as const;
const money = z.string().regex(/^-?\d+$/);
const row = z.object({
  day: z.iso.date().nullable(),
  sales: money,
  tierIncome: money,
  feeIncome: money,
  cost: money,
  commission: money,
  profit: money,
  topups: money,
  payouts: money,
  procurement: money,
  refunds: money,
  returns: money,
});
const check = z.object({ at: z.string(), issues: z.number() });
const payload = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  days: z.array(row),
  total: row,
  status: check.extend({ stale: z.boolean() }).nullable(),
  alerts: z.array(check.extend({ id: z.string(), samples: z.record(z.string(), z.array(z.string())) })),
});
const date = (time: number) => new Date(time).toISOString().slice(0, 10);
// 累计发生额可能超出单笔金额上限。
function decimal(s: string) {
  const n = BigInt(s),
    abs = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

function exportReport(name: string, rows: string[][]) {
  // 仅有固定词典、校验过的日期与金额，仍按文本导出公式起始符。
  const csv = rows
    .map((row) => row.map((s) => `"${/^[=+@\t\r-]/.test(s) ? "'" : ''}${s.replaceAll('"', '""')}"`).join(','))
    .join('\r\n');
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function Reports({ session, lang, t }: Props & { lang: string }) {
  const [
    title,
    start,
    end,
    day,
    total,
    sales,
    topups,
    payouts,
    procurement,
    refunds,
    download,
    checked,
    stale,
    alerts,
    note,
    returns,
  ] = text[lang as keyof typeof text] ?? text.en;
  const [from, setFrom] = useState(() => date(Date.now() - 29 * 86400000));
  const [until, setUntil] = useState(() => date(Date.now()));
  const [open, setOpen] = useState(false);
  const valid =
    from.length === 10 &&
    until.length === 10 &&
    from <= until &&
    Date.parse(until) - Date.parse(from) < 366 * 86400000 &&
    until < '9999-12-31';
  const to = valid ? date(Date.parse(until) + 86400000) : '';
  const query = useQuery({
    queryKey: ['reports', from, to],
    enabled: open && valid,
    queryFn: ({ signal }) => api(payload, session, `/finance/reports?from=${from}&to=${to}`, { signal }),
  });
  const h = [
    day,
    sales,
    t.tierIncome,
    t.feeIncome,
    t.expenses,
    t.commission,
    t.profit,
    topups,
    payouts,
    procurement,
    refunds,
    returns,
  ];
  const data = query.data;
  const rows = data
    ? [data.total, ...data.days].map((r) => [r.day ?? total, ...fields.map((k) => decimal(r[k]))])
    : [];
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      <p>{note}</p>
      <div className="inline">
        <label>
          {start}
          <input type="date" value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
        </label>
        <label>
          {end}
          <input type="date" value={until} onChange={(e) => setUntil(e.currentTarget.value)} />
        </label>
        <button type="button" disabled={!valid || query.isFetching} onClick={() => query.refetch()}>
          {t.refresh}
        </button>
      </div>
      {!valid ? (
        <p role="alert">{t.INVALID}</p>
      ) : query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : (
        <>
          {(!data.status || data.status.stale) && <p role="alert">{stale}</p>}
          {data.status && (
            <p role={data.status.issues ? 'alert' : 'status'}>
              {checked} · {new Date(data.status.at).toLocaleString(lang)} · {t.issues} {data.status.issues}
            </p>
          )}
          {!!data.alerts.length && (
            <details>
              <summary>{alerts}</summary>
              {data.alerts.map((x) => (
                <article key={x.id}>
                  <b>
                    {new Date(x.at).toLocaleString(lang)} · {t.issues} {x.issues}
                  </b>
                  {Object.values(x.samples)
                    .flat()
                    .map((ref) => (
                      <p key={ref}>
                        <code>{ref}</code>
                      </p>
                    ))}
                </article>
              ))}
            </details>
          )}
          <Export
            session={session}
            t={t}
            area="finance"
            count={rows.length}
            label={download}
            disabled={query.isFetching}
            save={() => exportReport(`accthub-${from}-${until}.csv`, [h, ...rows])}
          />
          <div style={{ overflow: 'auto', maxHeight: '28rem' }}>
            <table style={{ whiteSpace: 'nowrap', borderSpacing: '1em 0.5em', textAlign: 'right' }}>
              <caption>
                {from} – {until} · UTC · CNY
              </caption>
              <thead>
                <tr>
                  {h.map((name) => (
                    <th key={name}>{name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((cells) => (
                  <tr key={cells[0]}>
                    <th scope="row">{cells[0]}</th>
                    {fields.map((key, i) => (
                      <td key={key}>{cells[i + 1]}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </details>
  );
}
