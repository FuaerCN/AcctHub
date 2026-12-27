import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { ok } from './auth';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const labels = {
  'zh-CN': [
    '已领取订单例外退款',
    '订单编号（留空查看最近 30 笔）',
    '查询',
    '退款原因',
    '已退款',
    '确认全额退回钱包并追回佣金。已发卡密无法收回，库存和成本不变。',
    '确认退款',
  ],
  'zh-TW': [
    '已領取訂單例外退款',
    '訂單編號（留空查看最近 30 筆）',
    '查詢',
    '退款原因',
    '已退款',
    '確認全額退回錢包並追回佣金。已發卡密無法收回，庫存和成本不變。',
    '確認退款',
  ],
  en: [
    'Exceptional refunds for claimed orders',
    'Order ID (blank for last 30)',
    'Search',
    'Reason',
    'Refunded',
    'Refund the full amount to the wallet and recover commissions. Issued codes cannot be recalled. Stock and costs remain unchanged.',
    'Confirm refund',
  ],
  ja: [
    '受取後の例外返金',
    '注文 ID（空欄で直近30件）',
    '検索',
    '返金理由',
    '返金済み',
    'ウォレットに全額返金し、報酬を回収します。発行済みコードは回収できず、在庫と原価は変わりません。',
    '返金を確定',
  ],
  ko: [
    '수령 후 예외 환불',
    '주문 ID (빈칸이면 최근 30건)',
    '검색',
    '환불 사유',
    '환불 완료',
    '지갑으로 전액 환불하고 수수료를 회수합니다. 발급된 코드는 회수할 수 없으며 재고와 원가는 유지됩니다.',
    '환불 확인',
  ],
};
const orders = z.array(
  z.object({
    id: z.uuid(),
    title: z.string(),
    email: z.string(),
    promoCents: z.string().optional(),
    price: z.string().regex(/^\d+$/),
    at: z.string(),
    reason: z.string().nullable(),
  })
);
export function Reversal({ t, lang, session }: Props & { lang: string }) {
  const [title, label, search, reason, done, warning, confirm] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const client = useQueryClient();
  const [order, setOrder] = useState('');
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ['reversals', order],
    enabled: open,
    queryFn: ({ signal }) =>
      api(orders, session, `/finance/reversals${order ? `?id=${encodeURIComponent(order)}` : ''}`, {
        signal,
      }),
  });
  const refund = useMutation({
    mutationFn: (data: { id: string; reason: string }) => api(ok, session, '/finance/reversals', post(data)),
    onSuccess: () => client.invalidateQueries(),
  });
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          setOrder(String(new FormData(e.currentTarget).get('order')).trim());
        }}
      >
        <label>
          {label}
          <input name="order" maxLength={36} />
        </label>
        <button type="submit">{search}</button>
      </form>
      <Notice t={t} result={refund} />
      {query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : query.isPending ? (
        <p>{t.busy}</p>
      ) : !query.data.length ? (
        <p>{t.empty}</p>
      ) : (
        query.data.map((row) => (
          <details key={row.id}>
            <summary>
              {row.email} · {row.title} · ¥{formatCny(BigInt(row.price))}{' '}
              {row.promoCents && row.promoCents !== '0' && (
                <>
                  + {t.promo} ¥{formatCny(BigInt(row.promoCents))}
                </>
              )}{' '}
              {row.reason ? done : ''}
            </summary>
            <p>
              <code>{row.id}</code> · {new Date(row.at).toLocaleString(lang)}
            </p>
            {row.reason ? (
              <p>
                {reason} · {row.reason}
              </p>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  refund.mutate({ id: row.id, reason: String(new FormData(e.currentTarget).get('reason')) });
                }}
              >
                <label>
                  {reason}
                  <input name="reason" required maxLength={500} />
                </label>
                <label>
                  <input type="checkbox" required />
                  {warning}
                </label>
                <button type="submit" disabled={refund.isPending || query.isFetching}>
                  {confirm}
                </button>
              </form>
            )}
          </details>
        ))
      )}
    </details>
  );
}
