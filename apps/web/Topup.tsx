import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, type Props, post } from './fields';
import { api, issue } from './shop';
import { type PaymentTarget, paymentRequest } from './tender';

const words = {
  'zh-CN': [
    '银行卡充值',
    '前往 Stripe 付款',
    '核对到账',
    '已到账',
    '等待付款',
    '待核对',
    '已过期',
    '继续付款',
    '最低 ¥5，最高 ¥999,999.99。支付结果不明时请先核对，避免重复付款。',
  ],
  'zh-TW': [
    '信用卡儲值',
    '前往 Stripe 付款',
    '確認入帳',
    '已入帳',
    '等待付款',
    '待核對',
    '已過期',
    '繼續付款',
    '最低 ¥5，最高 ¥999,999.99。付款結果不明時請先核對，避免重複付款。',
  ],
  en: [
    'Card top-up',
    'Pay with Stripe',
    'Check payment',
    'Credited',
    'Pending',
    'Unconfirmed',
    'Expired',
    'Resume payment',
    '¥5 to ¥999,999.99. Check an uncertain payment before paying again.',
  ],
  ja: [
    'カード入金',
    'Stripe で支払う',
    '入金を確認',
    '入金済み',
    '支払い待ち',
    '未確認',
    '期限切れ',
    '支払いを再開',
    '¥5 ～ ¥999,999.99。重複を避けるため、再度支払う前に入金をご確認ください。',
  ],
  ko: [
    '카드 충전',
    'Stripe 결제',
    '결제 확인',
    '충전 완료',
    '결제 대기',
    '미확인',
    '만료',
    '결제 계속',
    '¥5~¥999,999.99. 중복 결제 방지를 위해 다시 결제하기 전에 확인하세요.',
  ],
};
const state = z.enum(['paid', 'pending', 'unknown', 'expired']);
const history = z.object({
  enabled: z.boolean(),
  items: z.array(z.object({ id: z.uuid(), state, cents: z.string().regex(/^\d+$/) })),
});
const checkout = z.url().refine((s) => new URL(s).origin === 'https://checkout.stripe.com');
const result = z.object({ state, url: checkout.nullish() });

import { Alipay } from './Alipay';
import { Epay } from './Epay';
export function Topup(props: Props & { lang: string; target?: PaymentTarget }) {
  return (
    <>
      <Alipay {...props} />
      <Epay {...props} />
      <StripeTopup {...props} />
    </>
  );
}
function StripeTopup({ session, t, lang, target }: Props & { lang: string; target?: PaymentTarget }) {
  const [title, pay, verify, paid, pending, unknown, expired, resume, hint] =
    words[lang as keyof typeof words] ?? words.en;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['topups'],
    queryFn: ({ signal }) => api(history, session, '/topups', { signal }),
  });
  const request = useRef<{ requestId: string; cents: string } | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const create = useMutation({
    mutationFn: async (form: FormData) => {
      if (target)
        return api(
          z.object({ url: checkout }),
          session,
          '/topups',
          post(await paymentRequest(session, target, 'stripe'))
        );
      const cents = amount(form);
      if (request.current?.cents !== cents) request.current = { requestId: crypto.randomUUID(), cents };
      return api(z.object({ url: checkout }), session, '/topups', post(request.current));
    },
    onSuccess: ({ url }) => {
      if (active.current) window.location.assign(url);
    },
    onError: () => query.refetch(),
  });
  const check = useMutation({
    mutationFn: (id: string) => api(result, session, `/topups/${id}/check`, post({})),
    onSuccess: async () => {
      request.current = null;
      await client.invalidateQueries();
    },
  });
  const returned = useRef(new URLSearchParams(location.search).get('topup'));
  const checkPayment = check.mutate;
  useEffect(() => {
    const id = returned.current;
    if (!id || !query.data?.enabled || !query.data.items.some((r) => r.id === id)) return;
    returned.current = null;
    window.history.replaceState(null, '', location.pathname);
    checkPayment(id);
  }, [query.data, checkPayment]);
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!query.data || (!query.data.enabled && !query.data.items.length)) return null;
  const busy = create.isPending || check.isPending;
  return (
    <details open={query.data.items.some((item) => item.state === 'unknown' || item.state === 'pending')}>
      <summary>{target ? 'Stripe' : title}</summary>
      {query.data.enabled && (!target || BigInt(target.cents) >= 500n) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) create.mutate(new FormData(e.currentTarget));
          }}
        >
          {target ? (
            <strong>
              {t.totalDue} ¥{formatCny(BigInt(target.cents))}
            </strong>
          ) : (
            <Amount label={t.amount} />
          )}
          <button type="submit" disabled={busy}>
            {pay}
          </button>
          {!target && <small>{hint}</small>}
        </form>
      )}
      {(create.error || check.error) && (
        <p role="alert">{t[issue(check.error ?? create.error ?? new Error())]}</p>
      )}
      {query.data.items.map((item) => (
        <p key={item.id}>
          <code>{item.id.slice(0, 8)}</code> ¥{formatCny(BigInt(item.cents))} ·{' '}
          {{ paid, pending, unknown, expired }[item.state]}{' '}
          {query.data?.enabled && (item.state === 'pending' || item.state === 'unknown') && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  create.reset();
                  check.mutate(item.id);
                }}
              >
                {verify}
              </button>
              {check.variables === item.id && check.data?.url && <a href={check.data.url}>{resume}</a>}
            </>
          )}
        </p>
      ))}
    </details>
  );
}
