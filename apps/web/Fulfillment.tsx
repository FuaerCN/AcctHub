import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { askDecision } from './decision';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

type Copy = {
  title: string;
  minutes: string;
  capacity: string;
  used: string;
  hint: string;
  threshold: string;
  help: string;
  confirm: string;
  own: string;
};
const words: Record<string, Copy> = {
  'zh-CN': {
    threshold: '普通零售审核起点（元，0 关闭）',
    help: '新订单实付达到起点需审核后领取，等待期间仍可退款。拼团和即时交付订单不进入人工审核。',
    confirm: '确认允许买家领取此订单？',
    own: '本人订单须由其他管理员审核。',
    title: '全店自动履约限额',
    minutes: '滚动窗口（分钟）',
    capacity: '最多交付件数（0 不限）',
    used: '当前窗口已交付',
    hint: '商城和分销共用额度，每件首次领取计一次。额度用尽暂停新下单和首次领取，退款与重复查看不受影响。',
  },
  'zh-TW': {
    threshold: '一般零售審核門檻（元，0 關閉）',
    help: '新訂單實付達門檻須審核後領取，等待期間仍可退款。團購及即時交付訂單不進入人工審核。',
    confirm: '確認允許買家領取此訂單？',
    own: '本人訂單須由其他管理員審核。',
    title: '全店自動履約限額',
    minutes: '滾動視窗（分鐘）',
    capacity: '最多交付件數（0 不限）',
    used: '目前視窗已交付',
    hint: '商城與分銷共用額度，每件首次領取計一次。額度用盡時暫停新訂單和首次領取，退款與重複查看不受影響。',
  },
  en: {
    threshold: 'Retail review threshold (CNY, 0 disables)',
    help: 'New retail orders at or above this amount require approval before claim. Buyers can refund while waiting. Group and immediate deliveries are exempt.',
    confirm: 'Allow the buyer to claim this order?',
    own: 'Another administrator must review your own order.',
    title: 'Store delivery limit',
    minutes: 'Rolling window (minutes)',
    capacity: 'Maximum items (0 for unlimited)',
    used: 'Delivered in this window',
    hint: 'Store and reseller orders share the limit. Each item counts once at first claim. At capacity, new orders and claims pause. Refunds and repeat views stay available.',
  },
  ja: {
    threshold: '通常注文の審査額（元、0 で無効）',
    help: '支払額が設定額以上の新規注文は受取前に承認が必要です。審査中も返金できます。共同購入と即時納品は対象外です。',
    confirm: 'この注文の受取を許可しますか？',
    own: '自分の注文は他の管理者が審査します。',
    title: '店舗全体の自動納品上限',
    minutes: '直近の集計期間（分）',
    capacity: '最大納品数（0 は無制限）',
    used: '期間内の納品数',
    hint: '店舗と再販で共通の上限です。各商品の初回受取を1件とし、上限到達時は新規注文と初回受取を停止します。返金と再表示は可能です。',
  },
  ko: {
    threshold: '일반 주문 검토 기준(위안, 0은 비활성)',
    help: '실결제액이 기준 이상인 새 주문은 수령 전 승인이 필요합니다. 검토 중 환불할 수 있습니다. 공동 구매와 즉시 배송은 제외됩니다.',
    confirm: '이 주문의 수령을 허용할까요?',
    own: '본인 주문은 다른 관리자가 검토해야 합니다.',
    title: '매장 자동 배송 한도',
    minutes: '최근 집계 기간(분)',
    capacity: '최대 배송 수량(0은 무제한)',
    used: '현재 기간 배송 수량',
    hint: '매장과 리셀러가 한도를 공유합니다. 상품별 첫 수령만 집계하며 한도에 도달하면 신규 주문과 첫 수령을 중지합니다. 환불과 재조회는 계속 가능합니다.',
  },
};
const limit = z.object({
  version: z.number(),
  minutes: z.number(),
  capacity: z.number(),
  used: z.number(),
  reviewCents: z.string(),
});
const queue = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      created: z.string(),
      price: z.string(),
      threshold: z.string(),
      own: z.boolean(),
    })
  ),
  more: z.boolean(),
});
const path = '/manage/fulfillment';
export function FulfillmentSettings({ session, lang, t }: Props & { lang: string }) {
  const w = words[lang] ?? words.en;
  const [page, setPage] = useState(0);
  const pending = useQuery({
    queryKey: ['fulfillment-reviews', page],
    queryFn: ({ signal }) => api(queue, session, `${path}/reviews?page=${page}`, { signal }),
    refetchInterval: import.meta.env.MODE === 'demo' ? false : 30000,
  });
  const approve = useMutation({
    mutationFn: (id: string) =>
      api(z.object({ ok: z.literal(true) }), session, `${path}/approve`, post({ id })),
    onSettled: () => pending.refetch(),
  });
  const q = useQuery({
    queryKey: ['fulfillment'],
    queryFn: ({ signal }) => api(limit, session, path, { signal }),
  });
  const update = useMutation({
    mutationFn: ({ input, version }: { input: FormData; version: number }) =>
      api(
        z.object({ ok: z.literal(true) }),
        session,
        path,
        post({
          version,
          minutes: Number(input.get('minutes')),
          capacity: Number(input.get('capacity')),
          reviewCents: amount(input),
        })
      ),
    onSuccess: () => q.refetch(),
  });
  const data = q.data;
  return (
    <section style={{ gridColumn: '1/-1' }}>
      <details>
        <summary>{w.title}</summary>
        <p>{w.hint}</p>
        <button
          type="button"
          className="plain"
          disabled={q.isFetching || update.isPending}
          onClick={() => Promise.all([q.refetch(), pending.refetch()])}
        >
          {t.refresh}
        </button>
        {q.error && <p role="alert">{t[issue(q.error)]}</p>}
        {data && (
          <form
            key={data.version}
            onSubmit={(e) => {
              e.preventDefault();
              const input = new FormData(e.currentTarget);
              update.mutate({ input, version: data.version });
            }}
          >
            {data.version > 0 && (
              <p>
                {w.used} · {data.used}
                {data.capacity > 0 ? ` / ${data.capacity}` : ''}
              </p>
            )}
            <label>
              {w.minutes}
              <input name="minutes" type="number" required min={1} max={1440} defaultValue={data.minutes} />
            </label>
            <label>
              {w.capacity}
              <input
                name="capacity"
                type="number"
                required
                min={0}
                max={1000000}
                defaultValue={data.capacity}
              />
            </label>
            <Amount key={data.version} label={w.threshold} value={formatCny(BigInt(data.reviewCents))} />
            <small>{w.help}</small>
            <button type="submit" disabled={q.isFetching || update.isPending}>
              {t.save}
            </button>
          </form>
        )}
        <Notice t={t} result={update} />
      </details>
      <h3>{t.pending}</h3>
      {pending.error && <p role="alert">{t[issue(pending.error)]}</p>}
      {pending.data && !pending.data.items.length && <p>{t.empty}</p>}
      <Notice t={t} result={approve} />
      {pending.data?.items.map((item) => (
        <article key={item.id} style={{ overflowWrap: 'anywhere' }}>
          <strong>
            {item.title} · ¥{formatCny(BigInt(item.price))}
          </strong>
          <p>
            {item.id} · {new Date(item.created).toLocaleString(lang)}
          </p>
          <small>
            {w.threshold} · ¥{formatCny(BigInt(item.threshold))}
          </small>
          {item.own ? (
            <p>{w.own}</p>
          ) : (
            <button
              type="button"
              disabled={approve.isPending}
              onClick={async () => {
                if (await askDecision(w.confirm)) approve.mutate(item.id);
              }}
            >
              {t.approve}
            </button>
          )}
        </article>
      ))}
      {page > 0 && (
        <button type="button" onClick={() => setPage(page - 1)}>
          {t.previous}
        </button>
      )}
      {pending.data?.more && (
        <button type="button" onClick={() => setPage(page + 1)}>
          {t.next}
        </button>
      )}
    </section>
  );
}
