import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { useRef } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, type Props, post } from './fields';
import { api, issue } from './shop';
import { type PaymentTarget, paymentRequest } from './tender';

const labels = {
  'zh-CN': [
    '支付宝充值',
    '生成付款码',
    '使用支付宝扫码付款，付款后请核对到账。结果不明时请勿重复付款。',
    '核对到账',
    '已到账',
    '待支付',
    '交易关闭',
    '待核对',
  ],
  'zh-TW': [
    '支付寶儲值',
    '產生付款碼',
    '使用支付寶掃碼付款，付款後請確認入帳。結果不明時請勿重複付款。',
    '確認入帳',
    '已入帳',
    '待付款',
    '交易關閉',
    '待核對',
  ],
  en: [
    'Alipay top-up',
    'Show QR code',
    'Scan in Alipay, then check your payment. Do not pay twice if the result is unclear.',
    'Check payment',
    'Credited',
    'Pending',
    'Closed',
    'Unconfirmed',
  ],
  ja: [
    'Alipay 入金',
    'QR コードを表示',
    'Alipay で読み取った後、入金をご確認ください。結果が不明な場合は再度支払わないでください。',
    '入金を確認',
    '入金済み',
    '支払い待ち',
    '取引終了',
    '未確認',
  ],
  ko: [
    '알리페이 충전',
    'QR 코드 표시',
    '알리페이로 스캔한 후 충전을 확인하세요. 결과가 불확실한 경우 다시 결제하지 마세요.',
    '입금 확인',
    '충전 완료',
    '결제 대기',
    '거래 종료',
    '미확인',
  ],
};
const state = z.enum(['unknown', 'pending', 'paid', 'closed']);
const schema = z.object({
  enabled: z.boolean(),
  items: z.array(z.object({ id: z.uuid(), cents: z.string().regex(/^\d+$/), state })),
});
const receipt = z.object({
  id: z.uuid(),
  state,
  qr: z
    .url()
    .refine((url) => new URL(url).origin === 'https://qr.alipay.com')
    .nullable(),
});

export function Alipay({ session, t, lang, target }: Props & { lang: string; target?: PaymentTarget }) {
  const [title, create, help, check, paid, pending, closed, unknown] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const client = useQueryClient();
  const previous = useRef<{ requestId: string; cents: string } | null>(null);
  const query = useQuery({
    queryKey: ['alipay'],
    queryFn: ({ signal }) => api(schema, session, '/alipay', { signal }),
  });
  const submit = useMutation({
    mutationFn: async (input: FormData | string) => {
      let path = '/alipay';
      if (typeof input === 'string') path = `/alipay/${input}/check`;
      else if (!target) {
        const cents = amount(input);
        if (previous.current?.cents !== cents) previous.current = { requestId: crypto.randomUUID(), cents };
      }
      const data = await api(
        receipt,
        session,
        path,
        post(
          typeof input === 'string'
            ? {}
            : target
              ? await paymentRequest(session, target, 'alipay')
              : previous.current
        )
      );
      if (data.state === 'paid' || data.state === 'closed') previous.current = null;
      return { ...data, image: data.qr ? await QRCode.toDataURL(data.qr, { width: 224 }) : null };
    },
    onSettled: () => client.invalidateQueries(),
  });
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!query.data || (!query.data.enabled && !query.data.items.length)) return null;
  const latest = submit.data;
  return (
    <details>
      <summary>{target ? 'Alipay' : title}</summary>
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
          <button type="submit" disabled={submit.isPending}>
            {create}
          </button>
          <small>{help}</small>
        </form>
      )}
      {submit.error && <p role="alert">{t[issue(submit.error)]}</p>}
      {submit.isPending && <p>{t.busy}</p>}
      {query.data.items.map((item) => (
        <article key={item.id}>
          <p>
            <code>{item.id.slice(0, 8)}</code> ¥{formatCny(BigInt(item.cents))} ·{' '}
            {{ paid, pending, closed, unknown }[item.state]}
          </p>
          {item.state === 'pending' && latest?.id === item.id && latest.image && (
            <img src={latest.image} alt={title} width={224} height={224} />
          )}
          {query.data?.enabled && (item.state === 'pending' || item.state === 'unknown') && (
            <button type="button" disabled={submit.isPending} onClick={() => submit.mutate(item.id)}>
              {check}
            </button>
          )}
        </article>
      ))}
    </details>
  );
}
