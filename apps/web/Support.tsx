import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import type { Person } from './auth';
import { Delivery, delivery } from './Delivery';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { RefundQueue, service } from './RefundQueue';
import { api, issue } from './shop';

type Words = Record<
  | 'title'
  | 'empty'
  | 'warranty'
  | 'expired'
  | 'staff'
  | 'buyer'
  | 'hint'
  | 'send'
  | 'close'
  | 'replace'
  | 'closed'
  | 'replaced'
  | 'confirm'
  | 'waitingStaff'
  | 'waitingBuyer'
  | 'start'
  | 'next'
  | 'previous',
  string
>;
const labels: Record<string, Words> = {
  'zh-CN': {
    title: '订单售后',
    empty: '暂无已领取的订单',
    warranty: '质保截止',
    expired: '已过保或无质保',
    staff: '客服',
    buyer: '买家',
    hint: '描述问题，请勿发送密码或卡密',
    send: '发送',
    close: '关闭工单',
    replace: '换发新卡',
    closed: '工单已关闭',
    replaced: '已换发，请回到订单查看新卡',
    confirm: '确认换卡？原卡将永久隔离，并扣减一张库存。',
    waitingStaff: '等待客服',
    waitingBuyer: '等待买家',
    start: '发起售后',
    next: '下一页',
    previous: '上一页',
  },
  'zh-TW': {
    title: '訂單售後',
    empty: '暫無已領取的訂單',
    warranty: '保固截止',
    expired: '已過保或無保固',
    staff: '客服',
    buyer: '買家',
    hint: '描述問題，請勿發送密碼或卡密',
    send: '傳送',
    close: '關閉工單',
    replace: '換發新卡',
    closed: '工單已關閉',
    replaced: '已換發，請回訂單查看新卡',
    confirm: '確認換卡？原卡將永久隔離，並扣減一張庫存。',
    waitingStaff: '等待客服',
    waitingBuyer: '等待買家',
    start: '申請售後',
    next: '下一頁',
    previous: '上一頁',
  },
  en: {
    title: 'Order support',
    empty: 'No claimed orders yet',
    warranty: 'Warranty ends',
    expired: 'Expired or no warranty',
    staff: 'Support',
    buyer: 'Buyer',
    hint: 'Describe the issue. Omit passwords and card codes.',
    send: 'Send',
    close: 'Close ticket',
    replace: 'Replace card',
    closed: 'Ticket closed',
    replaced: 'Replacement issued. Open your order to see the new card.',
    confirm: 'Replace this card? This quarantines the old card and consumes one unit.',
    waitingStaff: 'Awaiting support',
    waitingBuyer: 'Awaiting buyer',
    start: 'Get help',
    next: 'Next',
    previous: 'Previous',
  },
  ja: {
    title: '注文サポート',
    empty: '受取済みの注文はありません',
    warranty: '保証期限',
    expired: '保証対象外',
    staff: '担当者',
    buyer: '購入者',
    hint: 'パスワードやコードを含めずにご記入ください',
    send: '送信',
    close: '終了',
    replace: '再発行',
    closed: '終了しました',
    replaced: '再発行しました。注文画面で確認してください。',
    confirm: '再発行しますか？旧カードは隔離され、在庫が1枚減ります。',
    waitingStaff: '担当者待ち',
    waitingBuyer: '購入者待ち',
    start: '問い合わせ',
    next: '次へ',
    previous: '前へ',
  },
  ko: {
    title: '주문 지원',
    empty: '수령한 주문이 없습니다',
    warranty: '보증 만료',
    expired: '보증 대상 아님',
    staff: '상담원',
    buyer: '구매자',
    hint: '비밀번호나 코드를 제외하고 문제를 설명하세요',
    send: '전송',
    close: '문의 종료',
    replace: '카드 교환',
    closed: '문의 종료됨',
    replaced: '교환되었습니다. 주문에서 새 카드를 확인하세요.',
    confirm: '카드를 교환하시겠습니까? 기존 카드는 격리되고 재고가 1개 차감됩니다.',
    waitingStaff: '답변 대기',
    waitingBuyer: '구매자 대기',
    start: '문의하기',
    next: '다음',
    previous: '이전',
  },
};
const categories = z.enum(['missing', 'invalid', 'description', 'exchange', 'refund', 'other']);
const schema = z.array(
  z.object({
    id: z.uuid(),
    title: z.string(),
    kind: z.string(),
    own: z.boolean(),
    delivery,
    paid: z.string(),
    compensation: z.string().nullable(),
    reversed: z.boolean(),
    covered: z.boolean(),
    deadline: z.string(),
    messages: z.array(
      z.object({
        at: z.string(),
        category: categories,
        staff: z.boolean(),
        revision: z.number(),
        body: z.string(),
        action: z.enum(['message', 'replace', 'close']),
      })
    ),
  })
);
type Thread = z.infer<typeof schema>[number];
type Info = Props & { lang: string; user: Person };

export function Support(props: Info & { orderId?: string; clear: () => void }) {
  const { orderId, clear } = props;
  const { session, lang, t } = props;
  const w = labels[lang] ?? labels.en;
  const [page, setPage] = useState(0);
  const list = useQuery({
    queryKey: ['support', page, orderId],
    queryFn: ({ signal }) =>
      api(schema, session, orderId ? `/support?orderId=${orderId}` : `/support?page=${page}`, { signal }),
  });
  return (
    <main>
      <h2>{w.title}</h2>
      {orderId ? (
        <button type="button" onClick={clear}>
          {t.clearSearch}
        </button>
      ) : (
        <RefundQueue {...props} />
      )}
      {list.error ? (
        <p role="alert">{t[issue(list.error)]}</p>
      ) : !list.data ? (
        <p>{t.busy}</p>
      ) : list.data.length === 0 ? (
        <p>{w.empty}</p>
      ) : (
        list.data
          .slice(0, 20)
          .map((order) => <Conversation {...props} focused={!!orderId} order={order} key={order.id} />)
      )}
      <button type="button" onClick={() => list.refetch()} disabled={list.isFetching}>
        {list.error ? t.retry : t.refresh}
      </button>
      {page > 0 && (
        <button type="button" onClick={() => setPage(page - 1)}>
          {w.previous}
        </button>
      )}
      {list.data && list.data.length > 20 && (
        <button type="button" onClick={() => setPage(page + 1)}>
          {w.next}
        </button>
      )}
    </main>
  );
}
function Conversation({
  session,
  t,
  lang,
  user,
  order,
  focused,
}: Info & { order: Thread; focused: boolean }) {
  const w = labels[lang] ?? labels.en;
  const words = service(lang);
  const [category, setCategory] = useState<z.infer<typeof categories>>('other');
  const [credit, setCredit] = useState('');
  const last = order.messages.at(-1);
  const open = last?.action === 'message';
  const [body, setBody] = useState('');
  const client = useQueryClient();
  const action = useMutation({
    mutationFn: (kind: 'message' | 'close' | 'replace' | 'refund' | 'credit') =>
      api(
        z.object({ ok: z.literal(true) }),
        session,
        '/support',
        post({
          orderId: order.id,
          revision: last?.revision ?? 0,
          category,
          action: kind === 'refund' || kind === 'credit' ? 'close' : kind,
          decision: kind === 'credit' || kind === 'refund' ? kind : undefined,
          creditCents: kind === 'credit' ? credit : undefined,
          body: body.trim(),
        })
      ),
    onSuccess: () => setBody(''),
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['support'] }),
        client.invalidateQueries({ queryKey: ['refunds'] }),
        client.invalidateQueries({ queryKey: ['store'] }),
        client.invalidateQueries({ queryKey: ['assets'] }),
        client.invalidateQueries({ queryKey: ['orders'] }),
      ]);
    },
  });
  const status = order.reversed
    ? t.refunded
    : !last
      ? w.start
      : open
        ? last.staff
          ? w.waitingBuyer
          : w.waitingStaff
        : last.action === 'replace'
          ? w.replaced
          : w.closed;
  return (
    <article>
      <details open={focused}>
        <summary
          ref={(el) => {
            if (el && focused && document.activeElement === document.body) el.focus();
          }}
        >
          {order.title} · {status} · {order.id.slice(-8)}
        </summary>
        <small>
          {order.id} · ¥{formatCny(BigInt(order.paid))}
        </small>
        <Delivery info={order.delivery} lang={lang} />
        {order.compensation && (
          <p>
            {words.grant} · ¥{formatCny(BigInt(order.compensation))}
          </p>
        )}
        {!order.reversed && (
          <p>
            {order.covered ? `${w.warranty} ${new Date(order.deadline).toLocaleString(lang)}` : w.expired}
          </p>
        )}
        {order.messages.map((m) => (
          <p key={m.revision} style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
            <small>
              {words[m.category]} · {m.staff ? w.staff : w.buyer} · {new Date(m.at).toLocaleString(lang)}
            </small>
            <br />
            {m.body} {m.action === 'replace' ? w.replaced : m.action === 'close' ? w.closed : null}
          </p>
        ))}
        {!order.reversed && (order.own || open) && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (body.trim()) action.mutate('message');
            }}
          >
            {!open && (
              <label>
                {words.category}
                <select value={category} onChange={(e) => setCategory(categories.parse(e.target.value))}>
                  {categories.options.map((key) => (
                    <option key={key} value={key}>
                      {words[key]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {w.hint}
              <textarea
                required
                maxLength={1500}
                disabled={action.isPending}
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
            <button type="submit" disabled={action.isPending || !body.trim()}>
              {w.send}
            </button>
            {open && (
              <button
                className="plain"
                type="button"
                disabled={action.isPending}
                onClick={() => action.mutate('close')}
              >
                {w.close}
              </button>
            )}
            {open &&
              !order.own &&
              (user.role === 'admin' || user.duty === 'support') &&
              order.covered &&
              order.kind === 'card' && (
                <button
                  type="button"
                  disabled={action.isPending}
                  onClick={async () => {
                    if (await askDecision(w.confirm)) action.mutate('replace');
                  }}
                >
                  {w.replace}
                </button>
              )}
            {open && !order.own && user.role === 'admin' && (
              <fieldset disabled={action.isPending || !body.trim() || body.trim().length > 500}>
                <button
                  type="button"
                  onClick={async () => {
                    if (
                      await askDecision(
                        `${words.full} · ¥${formatCny(BigInt(order.paid))} · ${words.confirm}`
                      )
                    )
                      action.mutate('refund');
                  }}
                >
                  {words.full}
                </button>
                {!order.compensation && BigInt(order.paid) > 1n && (
                  <>
                    <label>
                      {words.cents}
                      <input
                        inputMode="numeric"
                        value={credit}
                        onChange={(e) => setCredit(e.target.value.replace(/\D/g, '').slice(0, 15))}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={!/^[1-9]\d*$/.test(credit) || BigInt(credit) >= BigInt(order.paid)}
                      onClick={async () => {
                        if (
                          await askDecision(
                            `${words.grant} · ¥${formatCny(BigInt(credit))} · ${words.confirm}`
                          )
                        )
                          action.mutate('credit');
                      }}
                    >
                      {words.grant}
                    </button>
                  </>
                )}
              </fieldset>
            )}
          </form>
        )}
        <Notice t={t} result={action} />
      </details>
    </article>
  );
}
