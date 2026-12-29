import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { deskWords } from './DeskWords';
import type { Props } from './fields';
import { api, issue } from './shop';

function words(lang: string) {
  const i = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  const w = (...v: [string, string, string, string, string]) => v[i] ?? v[2];
  return {
    ...deskWords(lang),
    days: w('天', '天', 'days', '日間', '일'),
    period: w('统计周期', '統計週期', 'Period', '集計期間', '기간'),
    item: w('按商品', '按商品', 'By SKU', '商品別', '상품별'),
    batch: w('按首发批次', '按首發批次', 'By initial batch', '初回ロット別', '최초 로트별'),
    none: w('无可归属批次', '無可歸屬批次', 'Unassigned batch', 'ロット不明', '로트 미지정'),
    direct: w('直接购买', '直接購買', 'Direct orders', '直接購入', '직접 구매'),
    conversion: w('预留转支付', '預留轉支付', 'Paid reservations', '確保から決済', '예약 후 결제'),
    sources: {
      direct: w('直接', '直接', 'Direct', '直接', '직접'),
      search: w('搜索', '搜尋', 'Search', '検索', '검색'),
      social: w('社交', '社群', 'Social', 'SNS', '소셜'),
      referral: w('外部推荐', '外部推薦', 'Referral', '参照元', '추천'),
      campaign: w('推广活动', '推廣活動', 'Campaign', 'キャンペーン', '캠페인'),
    },
    visits: w('访客会话', '訪客工作階段', 'Visitor sessions', '訪問セッション', '방문 세션'),
    refundVisits: w('发生退款', '發生退款', 'Refunded', '返金あり', '환불 발생'),
    views: w('详情浏览次数', '詳情瀏覽次數', 'Detail views', '詳細表示回数', '상세 조회 수'),
    age: w(
      '首发卡平均在库天数',
      '首發卡平均在庫天數',
      'Average days in stock before first sale',
      '初回販売までの平均在庫日数',
      '첫 판매 전 평균 재고 일수'
    ),
    started: w('发起', '發起', 'Started', '開始', '시작'),
    paid: w('已支付', '已支付', 'Paid', '支払済み', '결제 완료'),
    claimed: w('已领取', '已領取', 'Claimed', '受取済み', '수령 완료'),
    retained: w(
      '已领取且未撤销',
      '已領取且未撤銷',
      'Claimed and retained',
      '受取後取消なし',
      '수령 후 미취소'
    ),
    posted: w('销售成本', '銷售成本', 'Cost of sales', '売上原価', '매출원가'),
    refunded: w('退款与冲正', '退款與沖正', 'Refunds & reversals', '返金・取消', '환불 및 취소'),
    incentives: w('净营销费用', '淨行銷費用', 'Net incentives', '販促費純額', '순 판촉비'),
    compensation: w('售后补偿', '售後補償', 'Compensation', '補償', '보상'),
    replacements: w('换货成本', '換貨成本', 'Replacements', '交換原価', '교환 비용'),
    note: w(
      '按 UTC 发起日统计至今，直接购买计一次发起。百分比以发起笔数为基数。退款含消费金，冲正已冲减销售额，退款栏不再扣减利润。',
      '按 UTC 發起日統計至今，直接購買計一次發起。百分比以發起筆數為基數。退款含消費金，沖正已扣減銷售額，退款欄不再扣減利潤。',
      'UTC start date through now. Direct purchases count once. Rates use all starts. Refunds include store credits. Reversals reduce sales and are never deducted twice.',
      'UTC 開始日から現在まで。直接購入は1件、比率の分母は開始件数です。返金はポイントを含み、取消は売上から控除済みです。',
      'UTC 시작일 기준 현재까지 집계합니다. 직접 구매는 한 건이며 비율은 시작 건수 기준입니다. 환불은 적립금을 포함하며 취소분은 매출에서 이미 차감했습니다.'
    ),
  };
}

const cents = z.string().regex(/^-?\d+$/);
const metrics = z.object({
  views: z.number().nullable(),
  age: z.number().nullable(),
  direct: z.number(),
  started: z.number(),
  paid: z.number(),
  claimed: z.number(),
  retained: z.number(),
  sales: cents,
  cost: cents,
  refunds: cents,
  commission: cents,
  incentives: cents,
  compensation: cents,
  replacements: cents,
  profit: cents,
});
const response = z.object({
  journey: z.array(
    z.object({
      source: z.enum(['direct', 'search', 'social', 'referral', 'campaign']),
      visitors: z.number(),
      started: z.number(),
      paid: z.number(),
      claimed: z.number(),
      refunded: z.number(),
    })
  ),
  total: metrics,
  items: z.array(metrics.extend({ sku: z.uuid(), title: z.string(), batch: z.string().nullable() })),
  more: z.boolean(),
});
function money(value: string) {
  const amount = BigInt(value),
    n = amount < 0n ? -amount : amount;
  return `${amount < 0n ? '-' : ''}¥${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
}

export default function DeskAnalysis({ session, lang, t }: Props & { lang: string }) {
  const [days, setDays] = useState('30'),
    [by, setBy] = useState('sku'),
    [page, setPage] = useState(1),
    [sku, setSku] = useState('');
  const labels = words(lang);
  function choose(next: string, id = '') {
    setBy(next);
    setSku(id);
    setPage(1);
  }
  const params = new URLSearchParams({ days, by, page: String(page) });
  if (sku) params.set('sku', sku);
  const path = `analysis?${params}`;
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['desk', path],
    queryFn: ({ signal }) => api(response, session, `/manage/desk/${path}`, { signal }),
    refetchOnWindowFocus: false,
  });
  function breakdown(row: z.infer<typeof metrics>) {
    return (
      <div className="grid">
        {(
          [
            ['sales', labels.sales],
            ['cost', labels.posted],
            ['commission', labels.commission],
            ['incentives', labels.incentives],
            ['compensation', labels.compensation],
            ['replacements', labels.replacements],
            ['refunds', labels.refunded],
            ['profit', labels.profit],
          ] as const
        ).map(([field, label]) => (
          <span key={field}>
            <small>{label}</small>
            <strong>{money(row[field])}</strong>
          </span>
        ))}
      </div>
    );
  }
  function split(row: {
    views: number | null;
    age: number | null;
    started: number;
    direct: number;
    paid: number;
  }) {
    const held = row.started - row.direct,
      paid = row.paid - row.direct;
    return (
      <p>
        {row.views !== null && (
          <>
            {labels.views} {row.views} ·{' '}
          </>
        )}
        {row.age !== null && (
          <>
            {labels.age} {row.age} ·{' '}
          </>
        )}{' '}
        {labels.direct} {row.direct} · {labels.conversion}{' '}
        {held
          ? `${paid}/${held} (${(paid / held).toLocaleString(lang, { style: 'percent', maximumFractionDigits: 1 })})`
          : '—'}
      </p>
    );
  }
  const stages = ['started', 'paid', 'claimed', 'retained'] as const;
  return (
    <section>
      <div className="inline">
        <select
          value={days}
          aria-label={labels.period}
          onChange={(e) => {
            setDays(e.target.value);
            setPage(1);
          }}
        >
          {['7', '30', '90'].map((day) => (
            <option key={day} value={day}>
              {day} {labels.days}
            </option>
          ))}
        </select>
        <button type="button" className="plain" aria-pressed={by === 'sku'} onClick={() => choose('sku')}>
          {labels.item}
        </button>
        <button
          type="button"
          className="plain"
          id="desk-by-batch"
          aria-pressed={by === 'batch' && !sku}
          onClick={() => choose('batch')}
        >
          {labels.batch}
        </button>
      </div>
      {sku && (
        <code>
          {labels.batch} · {sku}
        </code>
      )}
      <p>{labels.note}</p>
      {error ? (
        <p role="alert">
          {t[issue(error)]}
          <button disabled={isFetching} type="button" onClick={() => void refetch()}>
            {t.retry}
          </button>
        </p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : (
        <div id="desk-analysis-result">
          <article>
            {stages.map((stage) => {
              const count = data.total[stage],
                rate = data.total.started ? count / data.total.started : null;
              return (
                <div key={stage} style={{ marginBlock: 10 }}>
                  <div className="between">
                    <span>{labels[stage]}</span>
                    <strong>
                      {count} ·{' '}
                      {rate === null
                        ? '—'
                        : rate.toLocaleString(lang, { style: 'percent', maximumFractionDigits: 1 })}
                    </strong>
                  </div>
                  <progress aria-label={labels[stage]} value={rate ?? 0} max={1} style={{ width: '100%' }} />
                </div>
              );
            })}
            {data.journey.map((j) => (
              <details key={j.source}>
                <summary>
                  {labels.sources[j.source]} · {labels.visits} {j.visitors} · {labels.paid}{' '}
                  {(j.paid / j.visitors).toLocaleString(lang, { style: 'percent', maximumFractionDigits: 1 })}
                </summary>
                <p>
                  {labels.started} {j.started} · {labels.paid} {j.paid} · {labels.claimed} {j.claimed} ·{' '}
                  {labels.refundVisits} {j.refunded}
                </p>
              </details>
            ))}
            {split(data.total)}
            {breakdown(data.total)}
          </article>
          {!data.items.length && <p>{t.empty}</p>}
          {data.items.map((row) => (
            <article key={`${row.sku}:${row.batch}`}>
              <strong>{row.title}</strong>
              <code>SKU · {row.sku}</code>
              {by === 'batch' && (
                <code>
                  {labels.batch} · {row.batch ?? labels.none}
                </code>
              )}
              <p>{stages.map((stage) => `${labels[stage]} ${row[stage]}`).join(' → ')}</p>
              {split(row)}
              {breakdown(row)}
              {by === 'sku' && (
                <button type="button" className="plain" onClick={() => choose('batch', row.sku)}>
                  {labels.batch}
                </button>
              )}
            </article>
          ))}
          {(page > 1 || data.more) && (
            <div className="inline">
              <button type="button" className="plain" disabled={page === 1} onClick={() => setPage(page - 1)}>
                {t.previous}
              </button>
              {page}
              <button type="button" className="plain" disabled={!data.more} onClick={() => setPage(page + 1)}>
                {t.next}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
