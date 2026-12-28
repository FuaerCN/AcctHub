import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

type Common = Props & { lang: string; admin: boolean };
function words(lang: string) {
  const index = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  const w = (...list: [string, string, string, string, string]) => list[index] ?? list[2];
  return {
    title: w('通知中心', '通知中心', 'Notifications', '通知センター', '알림 센터'),
    inbox: w('站内信', '站內信', 'Inbox', '受信箱', '받은 알림'),
    watch: w('商品提醒', '商品提醒', 'Item alerts', '商品通知', '상품 알림'),
    unread: w('仅未读', '僅未讀', 'Unread only', '未読のみ', '읽지 않은 알림만'),
    read: w('标为已读', '標為已讀', 'Mark read', '既読にする', '읽음으로 표시'),
    page: w('标记本页已读', '標記本頁已讀', 'Mark page read', 'ページを既読にする', '이 페이지 모두 읽음'),
    support: w('售后有新回复', '售後有新回覆', 'Support updated', 'サポートから返信', '지원 답변 도착'),
    expiry: w(
      '服务即将到期',
      '服務即將到期',
      'Service expiring soon',
      'サービス期限間近',
      '서비스 만료 임박'
    ),
    price: w('已达到目标价', '已達目標價', 'Target price reached', '希望価格に到達', '목표 가격 도달'),
    restock: w('商品已到货', '商品已到貨', 'Back in stock', '再入荷', '재입고'),
    payment: w(
      '有待处理的退款，请核对退款去向',
      '有待處理的退款，請核對退款去向',
      'Refund pending. Check the refund destination.',
      '返金先をご確認ください。',
      '환불 대기 중입니다. 환불 경로를 확인하세요.'
    ),
    finance: w(
      '财务异常，请查看工作台',
      '財務異常，請查看工作臺',
      'Financial discrepancy. Review the dashboard.',
      '会計異常。ダッシュボードを確認してください。',
      '재무 이상입니다. 대시보드를 확인하세요.'
    ),
    paused: w('店铺暂停交易', '店鋪暫停交易', 'Trading paused', '取引を停止しました', '거래 중지'),
    resumed: w('店铺恢复交易', '店鋪恢復交易', 'Trading resumed', '取引を再開しました', '거래 재개'),
    target: w('目标价（元）', '目標價（元）', 'Target price (CNY)', '希望価格（人民元）', '목표 가격 (위안)'),
    cancel: w('取消降价提醒', '取消降價提醒', 'Cancel price alert', '値下げ通知を解除', '가격 알림 취소'),
    on: w('订阅到货提醒', '訂閱到貨提醒', 'Notify when in stock', '再入荷を通知', '재입고 알림 신청'),
    off: w('取消到货提醒', '取消到貨提醒', 'Cancel restock alert', '再入荷通知を解除', '재입고 알림 취소'),
    info: w(
      '设置低于当前售价的目标价。有货且达标时提醒一次，不锁价也不锁库存。',
      '設定低於目前售價的目標價。有貨且達標時提醒一次，不保留價格或庫存。',
      'Choose a target below today’s price. Alerts fire once while in stock and reserve neither price nor stock.',
      '現在価格より低い希望価格を指定してください。在庫があり希望価格以下になった時に一度通知します。価格と在庫は確保されません。',
      '현재 가격보다 낮은 목표 가격을 정하세요. 재고가 있고 목표 가격에 도달하면 한 번 알립니다. 가격이나 재고는 보장되지 않습니다.'
    ),
    search: w('商品名称或 SKU', '商品名稱或 SKU', 'Item name or SKU', '商品名または SKU', '상품명 또는 SKU'),
  };
}
const cents = z.string().regex(/^\d{1,19}$/);
const currency = (n: string) => `¥${formatCny(BigInt(n))}`;
const feed = z.object({
  more: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum([
        'reserved',
        'claimed',
        'refunded',
        'revoked',
        'support',
        'expiry',
        'price',
        'restock',
        'payment',
        'finance',
        'paused',
        'resumed',
      ]),
      title: z.string().nullable(),
      purchase: z.uuid().nullable(),
      cents: cents.nullable(),
      issued: z.string(),
      expires: z.string().nullable(),
      seen: z.boolean(),
    })
  ),
});
const item = z.object({
  sku: z.uuid(),
  title: z.string(),
  available: z.number(),
  price: cents,
  target: cents.nullable(),
  mail: z.boolean().nullable(),
  restock: z.boolean(),
});
const watches = z.object({ items: z.array(item), more: z.boolean(), mail: z.boolean() });
function Paging({
  page,
  set,
  t,
  more,
}: {
  page: number;
  set: (page: number) => void;
  t: Props['t'];
  more: boolean;
}) {
  if (!more && page === 1) return null;
  return (
    <div className="inline">
      <button className="plain" type="button" disabled={page === 1} onClick={() => set(page - 1)}>
        {t.previous}
      </button>
      {page}
      <button className="plain" type="button" disabled={!more} onClick={() => set(page + 1)}>
        {t.next}
      </button>
    </div>
  );
}
function Feed({ session, t, lang, admin }: Common) {
  const [page, set] = useState(1),
    [unread, filter] = useState(false);
  const client = useQueryClient(),
    w = words(lang);
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['notifications', admin, page, unread],
    queryFn: ({ signal }) =>
      api(feed, session, `/notifications?page=${page}&unread=${unread ? '1' : '0'}`, { signal }),
  });
  const mark = useMutation({
    mutationFn: (ids: string[]) =>
      api(z.object({ count: z.number() }), session, '/notifications/read', post({ ids })),
    onSuccess: () => client.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const ids = (data?.items ?? []).filter((row) => !row.seen).map((row) => row.id);
  const labels = { ...w, reserved: t.reserved, claimed: t.claimed, refunded: t.refunded, revoked: t.revoked };
  return (
    <>
      <div className="inline">
        <label>
          <input
            type="checkbox"
            checked={unread}
            onChange={(e) => {
              filter(e.target.checked);
              set(1);
            }}
          />
          {w.unread}
        </label>
        <button
          type="button"
          className="plain"
          disabled={!ids.length || mark.isPending || isFetching}
          onClick={() => mark.mutate(ids)}
        >
          {w.page}
        </button>
        <button
          type="button"
          className="plain"
          aria-label={`${w.inbox} · ${t.refresh}`}
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {t.refresh}
        </button>
      </div>
      {mark.error && <p role="alert">{t[issue(mark.error)]}</p>}
      {error ? (
        <p role="alert">{t[issue(error)]}</p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : (
        <>
          {data.items.length === 0 && <p>{t.empty}</p>}
          {data.items.map((row) => (
            <article key={row.id}>
              <small>{new Date(row.issued).toLocaleString(lang)}</small>
              <p>
                {!row.seen && '● '}
                <strong>{labels[row.kind]}</strong> {row.title} {row.cents && currency(row.cents)}
              </p>
              {row.purchase && <code>{row.purchase}</code>}
              {row.expires && (
                <p>
                  {t.expires} · {new Date(row.expires).toLocaleString(lang)}
                </p>
              )}
              {!row.seen && (
                <button
                  type="button"
                  className="plain"
                  disabled={mark.isPending || isFetching}
                  onClick={() => mark.mutate([row.id])}
                >
                  {w.read}
                </button>
              )}
            </article>
          ))}
          <Paging page={page} set={set} t={t} more={data.more} />
        </>
      )}
    </>
  );
}
function WatchItem({
  session,
  t,
  lang,
  product,
  mail,
}: Common & { product: z.infer<typeof item>; mail: boolean }) {
  const w = words(lang),
    client = useQueryClient();
  const { sku, title, price, available, target, restock } = product;
  const update = useMutation({
    mutationFn: (input: 'cancel' | 'stock' | FormData) => {
      const ok = z.object({ ok: z.literal(true) });
      if (input === 'stock')
        return api(ok, session, '/restock-alerts', post({ sku, lang, subscribe: !restock }));
      const body =
        input === 'cancel'
          ? { action: 'cancel', sku }
          : { action: 'watch', sku, lang, target: amount(input), mail: input.has('mail') };
      return api(ok, session, '/notifications/watches', post(body));
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ['notification-watches'] });
      await client.invalidateQueries({ queryKey: ['restock-alerts'] });
    },
  });
  return (
    <article>
      <strong>
        {title} · {currency(price)}
      </strong>
      <p>
        <code>{sku}</code>
      </p>
      {(available === 0 || restock) && (
        <button
          type="button"
          className="plain"
          disabled={update.isPending}
          onClick={() => update.mutate('stock')}
        >
          {restock ? w.off : w.on}
        </button>
      )}
      {(price !== '1' || target) && (
        <form
          className="inline"
          key={target}
          onSubmit={(e) => {
            e.preventDefault();
            if (!update.isPending) update.mutate(new FormData(e.currentTarget));
          }}
        >
          <Amount label={w.target} value={target ? formatCny(BigInt(target)) : undefined} />
          {mail && (
            <label>
              <input name="mail" type="checkbox" defaultChecked={product.mail ?? false} />
              {t.email}
            </label>
          )}
          <button type="submit" disabled={update.isPending}>
            {t.save}
          </button>
          {target && (
            <button
              type="button"
              className="plain"
              disabled={update.isPending}
              onClick={() => update.mutate('cancel')}
            >
              {w.cancel}
            </button>
          )}
        </form>
      )}
      <Notice t={t} result={update} />
    </article>
  );
}
function Watches(props: Common) {
  const { session, t, lang } = props,
    w = words(lang);
  const [page, set] = useState(1),
    [q, search] = useState('');
  const { data, error } = useQuery({
    queryKey: ['notification-watches', q, page],
    queryFn: ({ signal }) =>
      api(watches, session, `/notifications/watches?${new URLSearchParams({ q, page: String(page) })}`, {
        signal,
      }),
  });
  return (
    <>
      <p>{w.info}</p>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          search(String(new FormData(e.currentTarget).get('q')).trim());
          set(1);
        }}
      >
        <input type="search" name="q" aria-label={w.search} placeholder={w.search} maxLength={100} />
        <button type="submit">{t.search}</button>
      </form>
      {error ? (
        <p role="alert">{t[issue(error)]}</p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : (
        <>
          {!data.items.length && <p>{t.empty}</p>}
          <div className="grid">
            {data.items.map((product) => (
              <WatchItem {...props} product={product} key={product.sku} mail={data.mail} />
            ))}
          </div>
          <Paging t={t} page={page} set={set} more={data.more} />
        </>
      )}
    </>
  );
}
export default function Notifications(props: Common & { expanded?: boolean }) {
  const [opened, open] = useState(!!props.expanded),
    [watch, change] = useState(false);
  const w = words(props.lang);
  return (
    <details id="notifications" open={props.expanded} onToggle={(e) => open(e.currentTarget.open)}>
      <summary>{w.title}</summary>
      {opened && (
        <>
          <div className="inline">
            <button
              type="button"
              className={watch ? 'plain' : ''}
              aria-pressed={!watch}
              onClick={() => change(false)}
            >
              {w.inbox}
            </button>
            <button
              type="button"
              className={watch ? '' : 'plain'}
              aria-pressed={watch}
              onClick={() => change(true)}
            >
              {w.watch}
            </button>
          </div>
          {watch ? <Watches {...props} /> : <Feed {...props} />}
        </>
      )}
    </details>
  );
}
