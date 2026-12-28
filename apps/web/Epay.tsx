import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, type Props, post } from './fields';
import { api, issue } from './shop';
import { type PaymentTarget, paymentRequest } from './tender';

const labels = {
  'zh-CN': ['易支付充值', '支付方式', '支付宝', '微信支付', '前往收银台', '核对到账', '已到账', '等待确认'],
  'zh-TW': ['易支付儲值', '付款方式', '支付寶', '微信支付', '前往收銀台', '確認入帳', '已入帳', '等待確認'],
  en: [
    'Epay top-up',
    'Payment method',
    'Alipay',
    'WeChat Pay',
    'Proceed to checkout',
    'Check payment',
    'Credited',
    'Pending',
  ],
  ja: ['Epay 入金', '支払方法', 'Alipay', 'WeChat Pay', '決済に進む', '確認', '入金済み', '確認待ち'],
  ko: ['Epay 충전', '결제 수단', '알리페이', '위챗페이', '결제하기', '결제 확인', '충전 완료', '대기 중'],
};
const state = z.enum(['pending', 'paid']);
const schema = z.object({
  enabled: z.boolean(),
  items: z.array(z.object({ id: z.uuid(), cents: z.string().regex(/^\d+$/), state })),
});
const payment = z.object({
  action: z
    .url()
    .refine((s) => new URL(s).protocol === 'https:' && new URL(s).pathname === '/api/pay/submit'),
  fields: z.record(z.string(), z.string()),
});

export function Epay({ session, t, lang, target }: Props & { lang: string; target?: PaymentTarget }) {
  const [title, method, alipay, wechat, pay, verify, paid, pending] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const client = useQueryClient();
  const previous = useRef<{ requestId: string; cents: string; channel: string } | null>(null);
  const query = useQuery({
    queryKey: ['epay'],
    queryFn: ({ signal }) => api(schema, session, '/epay', { signal }),
  });
  const submit = useMutation({
    mutationFn: async (form: FormData) => {
      if (target) {
        const channel = String(form.get('channel'));
        const paymentInput = await paymentRequest(session, target, 'epay', channel);
        return api(payment, session, '/epay', post({ ...paymentInput, channel }));
      }
      const cents = amount(form),
        channel = String(form.get('channel'));
      if (previous.current?.cents !== cents || previous.current.channel !== channel)
        previous.current = { requestId: crypto.randomUUID(), cents, channel };
      return api(payment, session, '/epay', post(previous.current));
    },
    onError: () => query.refetch(),
  });
  const gatewayForm = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (submit.data) gatewayForm.current?.submit();
  }, [submit.data]);
  const check = useMutation({
    mutationFn: (id: string) => api(z.object({ state }), session, `/epay/${id}/check`, post({})),
    onSuccess: async () => {
      previous.current = null;
      await client.invalidateQueries();
    },
  });
  const returned = useRef(new URLSearchParams(location.search).get('epay'));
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
  return (
    <details open={!!check.variables}>
      <summary>{target ? 'Epay' : title}</summary>
      {query.data.enabled && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!submit.isPending) submit.mutate(new FormData(e.currentTarget));
          }}
        >
          {target ? (
            <strong>
              {t.totalDue} ¥{formatCny(BigInt(target.cents))}
            </strong>
          ) : (
            <Amount label={t.amount} />
          )}
          <label>
            {method}
            <select name="channel">
              <option value="alipay">{alipay}</option>
              <option value="wxpay">{wechat}</option>
            </select>
          </label>
          <button type="submit" disabled={submit.isPending || submit.isSuccess}>
            {pay}
          </button>
        </form>
      )}
      {submit.data && (
        <form hidden ref={gatewayForm} action={submit.data.action} method="POST">
          {Object.entries(submit.data.fields).map(([k, v]) => (
            <input key={k} name={k} type="hidden" value={v} />
          ))}
        </form>
      )}
      {(submit.error || check.error) && (
        <p role="alert">{t[issue(submit.error ?? check.error ?? new Error())]}</p>
      )}
      {query.data.items.map((item) => (
        <p key={item.id}>
          <code>{item.id.slice(0, 8)}</code> ¥{formatCny(BigInt(item.cents))} ·{' '}
          {item.state === 'paid' ? paid : pending}{' '}
          {query.data?.enabled && item.state === 'pending' && (
            <button type="button" disabled={check.isPending} onClick={() => check.mutate(item.id)}>
              {verify}
            </button>
          )}
        </p>
      ))}
    </details>
  );
}
