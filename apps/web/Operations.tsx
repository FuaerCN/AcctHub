import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const words: Record<string, string[]> = {
  'zh-CN': [
    '订单中心',
    '买家邮箱或订单号',
    '全部状态',
    '分销接口',
    '组合套餐',
    '详情',
    '优惠',
    '质保截止',
    '沟通中',
    '已关闭',
    '已换卡',
    '换卡次数',
    '后台退款',
    '确认全额退回买家钱包并释放库存？',
    '仅普通待领取订单可退款。拼团由系统结算，已领取订单请通过售后处理。',
    '下单时间',
    '处理时间',
  ],
  'zh-TW': [
    '訂單中心',
    '買家信箱或訂單編號',
    '全部狀態',
    '分銷介面',
    '組合套餐',
    '詳情',
    '優惠',
    '保固截止',
    '溝通中',
    '已關閉',
    '已換卡',
    '換卡次數',
    '後台退款',
    '確認全額退回買家錢包並釋出庫存？',
    '僅普通待領取訂單可退款。拼團由系統結算，已領取訂單請透過售後處理。',
    '下單時間',
    '處理時間',
  ],
  en: [
    'Order center',
    'Buyer email or order ID',
    'All statuses',
    'Reseller API',
    'Bundle',
    'Details',
    'Discount',
    'Warranty until',
    'Open',
    'Closed',
    'Replaced',
    'Replacements',
    'Admin refund',
    'Return the full amount to the buyer’s wallet and release the stock?',
    'Only unclaimed standard orders qualify. Group orders settle automatically. Use support for claimed orders.',
    'Placed',
    'Processed',
  ],
  ja: [
    '注文管理',
    '購入者メールまたは注文番号',
    'すべての状態',
    '販売店 API',
    'セット',
    '詳細',
    '割引',
    '保証期限',
    '対応中',
    '完了',
    '交換済み',
    '交換回数',
    '管理者返金',
    '購入者のウォレットに全額返金し、在庫を戻しますか？',
    '未受領の通常注文のみ返金できます。共同購入は自動精算、受領後はサポートで対応してください。',
    '注文日時',
    '処理日時',
  ],
  ko: [
    '주문 관리',
    '구매자 이메일 또는 주문 번호',
    '전체 상태',
    '리셀러 API',
    '묶음 상품',
    '상세',
    '할인',
    '보증 만료',
    '처리 중',
    '종료',
    '교체 완료',
    '교체 횟수',
    '관리자 환불',
    '구매자 지갑에 전액 환불하고 재고를 복원하시겠습니까?',
    '미수령 일반 주문만 환불 가능합니다. 공동 구매는 자동 정산되며 수령 후에는 고객 지원을 이용하세요.',
    '주문 일시',
    '처리 일시',
  ],
};
const states = ['reserved', 'forming', 'claimed', 'refunded', 'revoked'] as const;
const row = z.object({
  id: z.uuid(),
  title: z.string(),
  price: z.string(),
  customer: z.string(),
  state: z.enum(states),
  created: z.string(),
  kind: z.enum(['card', 'license']),
  channel: z.enum(['store', 'group', 'bundle', 'reseller']),
});
const pageSchema = z.object({ items: z.array(row), more: z.boolean() });
const detail = row.extend({
  sku: z.uuid(),
  discount: z.string(),
  finished: z.string().nullable(),
  revoked: z.string().nullable(),
  adminRefund: z.string().nullable(),
  warranty: z.string().nullable(),
  support: z.enum(['message', 'close', 'replace']).nullable(),
  replacements: z.number(),
  refundable: z.boolean(),
});
const path = '/manage/orders';
const money = (value: string) => `¥${formatCny(BigInt(value))}`;
type Page = Props & { lang: string };
function OrderDetail({ t, session, lang, id }: Page & { id: string }) {
  const labels = words[lang] ?? words.en;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['operations', id],
    queryFn: ({ signal }) => api(detail, session, `${path}/${id}`, { signal }),
  });
  const refund = useMutation({
    mutationFn: (reason: string) =>
      api(z.object({ ok: z.literal(true) }), session, `${path}/${id}/refund`, post({ reason })),
    onSettled: () =>
      Promise.all(
        ['operations', 'manage', 'orders', 'store', 'finance', 'coupons'].map((key) =>
          client.invalidateQueries({ queryKey: [key] })
        )
      ),
  });
  const d = query.data;
  const date = (value: string) => new Date(value).toLocaleString(lang);
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!d) return <p>{t.busy}</p>;
  return (
    <>
      <p>
        {t[d.kind]} · {t[d.state]} · {labels[6]} {money(d.discount)}
      </p>
      <small>SKU · {d.sku}</small>
      {d.finished && (
        <p>
          {labels[16]} · {date(d.finished)}
        </p>
      )}
      {d.revoked && (
        <p>
          {t.revoked} · {date(d.revoked)}
        </p>
      )}
      {d.adminRefund && (
        <p>
          {labels[12]} · {date(d.adminRefund)}
        </p>
      )}
      {d.warranty && !d.revoked && (
        <p>
          {labels[7]} · {date(d.warranty)}
        </p>
      )}
      {d.support && (
        <p>
          {t.support} · {{ message: labels[8], close: labels[9], replace: labels[10] }[d.support]} ·{' '}
          {labels[11]} {d.replacements}
        </p>
      )}
      {d.refundable && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const reason = String(new FormData(e.currentTarget).get('reason')).trim();
            if (
              reason &&
              window.confirm(
                `${labels[13]}\n${d.title} · ${money(d.price)} · ${d.customer}\n${id}\n${reason}`
              )
            )
              refund.mutate(reason);
          }}
        >
          <label>
            {t.tradeReason}
            <input required name="reason" maxLength={300} pattern=".*\S.*" disabled={refund.isPending} />
          </label>
          <button type="submit" disabled={refund.isPending || query.isFetching}>
            {labels[12]} · {money(d.price)}
          </button>
        </form>
      )}
      <Notice result={refund} t={t} />
    </>
  );
}
export function Operations({ t, lang, session }: Page) {
  const labels = words[lang] ?? words.en;
  const [filter, setFilter] = useState({ q: '', state: 'all', page: '1' });
  const [open, setOpen] = useState(false);
  const [selected, select] = useState('');
  const query = useQuery({
    queryKey: ['operations', 'list', filter],
    enabled: open,
    queryFn: ({ signal }) => api(pageSchema, session, `${path}?${new URLSearchParams(filter)}`, { signal }),
  });
  const channel = { store: t.store, reseller: labels[3], group: t.groups, bundle: labels[4] };
  function turn(delta: number) {
    select('');
    setFilter({ ...filter, page: String(Number(filter.page) + delta) });
  }
  return (
    <details
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) select('');
      }}
    >
      <summary>{labels[0]}</summary>
      <p>{labels[14]}</p>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          select('');
          const next = { q: String(data.get('q')).trim(), state: String(data.get('state')), page: '1' };
          if (filter.q === next.q && filter.state === next.state && filter.page === '1') query.refetch();
          else setFilter(next);
        }}
      >
        <input name="q" type="search" maxLength={254} aria-label={labels[1]} placeholder={labels[1]} />
        <select name="state" aria-label={labels[2]}>
          <option value="all">{labels[2]}</option>
          {states.map((s) => (
            <option key={s} value={s}>
              {t[s]}
            </option>
          ))}
        </select>
        <button type="submit">{t.search}</button>
        <button
          type="button"
          className="plain"
          disabled={query.isFetching}
          onClick={() => {
            select('');
            query.refetch();
          }}
        >
          {t.refresh}
        </button>
      </form>
      {query.error && <p role="alert">{t[issue(query.error)]}</p>}
      {query.isPending && <p>{t.busy}</p>}
      {query.data?.items.length === 0 && <p>{t.empty}</p>}
      {query.data?.items.map((item) => (
        <article className="order" key={item.id}>
          <small>
            {channel[item.channel]} · {item.customer} · {t[item.state]}
          </small>
          <h3>
            {item.title} · {money(item.price)}
          </h3>
          <small>
            {labels[15]} · {new Date(item.created).toLocaleString(lang)}
          </small>
          <p>
            <code>{item.id}</code>
          </p>
          <button
            type="button"
            className="plain"
            aria-expanded={selected === item.id}
            onClick={() => select(selected === item.id ? '' : item.id)}
          >
            {labels[5]}
          </button>
          {selected === item.id && <OrderDetail t={t} lang={lang} session={session} id={item.id} />}
        </article>
      ))}
      <div className="between">
        <button type="button" disabled={filter.page === '1'} onClick={() => turn(-1)}>
          {t.previous}
        </button>
        {filter.page}
        <button type="button" disabled={!query.data?.more} onClick={() => turn(1)}>
          {t.next}
        </button>
      </div>
    </details>
  );
}
