import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { type Props, post } from './fields';
import { api, issue } from './shop';

const labels = {
  'zh-CN': [
    'Stripe 充值原路退款',
    '充值单号（留空查看最近记录）',
    '查询',
    '退款原因',
    '确认从钱包冻结本笔充值全款并向原付款方式退款，此操作不可撤回。',
    '发起退款',
    '只核对结果',
    '可申请',
    '结果未知，资金保留，请勿重复付款',
    '渠道处理中，资金保留',
    '原路退款成功',
    '退款失败，余额已解冻',
  ],
  'zh-TW': [
    'Stripe 儲值原路退款',
    '儲值單號（留空查看最近記錄）',
    '查詢',
    '退款原因',
    '確認從錢包凍結本筆儲值全款並退回原付款方式，無法撤回。',
    '申請退款',
    '只核對結果',
    '可申請',
    '結果未知，保留資金，請勿重複付款',
    '處理中，保留資金',
    '原路退款成功',
    '退款失敗，餘額已解凍',
  ],
  en: [
    'Stripe top-up refunds',
    'Top-up ID (blank for recent records)',
    'Search',
    'Reason',
    'Hold the entire top-up amount and refund the original payment method. This cannot be undone.',
    'Start refund',
    'Check only',
    'Available',
    'Unconfirmed. Funds held. Do not pay again.',
    'Pending. Funds held.',
    'Refunded to original payment method',
    'Failed. Funds released.',
  ],
  ja: [
    'Stripe 入金の返金',
    '入金 ID（空欄で最新履歴）',
    '検索',
    '返金理由',
    '全額を保留し、元の支払方法に返金します。取り消せません。',
    '返金開始',
    '結果のみ確認',
    '申請可能',
    '結果不明。残高保留中。再送金しないでください。',
    '処理中。残高保留中。',
    '元の支払方法へ返金済み',
    '返金失敗。保留解除済み。',
  ],
  ko: [
    'Stripe 충전 환불',
    '충전 ID (빈칸이면 최근 내역)',
    '검색',
    '사유',
    '충전액 전액을 보류하고 원래 결제 수단으로 환불합니다. 취소할 수 없습니다.',
    '환불 시작',
    '결과만 확인',
    '신청 가능',
    '미확인. 잔액 보류 중입니다. 다시 송금하지 마세요.',
    '처리 중. 잔액 보류 중.',
    '기존 결제 수단으로 환불 완료',
    '환불 실패. 잔액 보류 해제.',
  ],
};
const state = z.enum(['available', 'pending', 'unknown', 'succeeded', 'failed']);
const result = z.object({ state });
const schema = z.object({
  enabled: z.boolean(),
  items: z.array(
    result.extend({
      id: z.uuid(),
      email: z.string(),
      at: z.string(),
      cents: z.string().regex(/^\d+$/),
      reason: z.string().nullable(),
      receipt: z.string().nullable(),
    })
  ),
});

export function Returns(props: Props & { lang: string }) {
  return (
    <>
      {(['stripe', 'alipay', 'epay'] as const).map((provider) => (
        <ProviderReturns {...props} key={provider} provider={provider} />
      ))}
    </>
  );
}
function ProviderReturns({
  t,
  session,
  lang,
  provider,
}: Props & { lang: string; provider: 'stripe' | 'alipay' | 'epay' }) {
  const name =
    provider === 'stripe'
      ? 'Stripe'
      : provider === 'alipay'
        ? ({ 'zh-CN': '支付宝', 'zh-TW': '支付寶', ja: 'アリペイ', ko: '알리페이' }[lang] ?? 'Alipay')
        : ({ 'zh-CN': '易支付', 'zh-TW': '易支付' }[lang] ?? 'Epay');
  const [title, label, search, why, warning, start, check, available, unknown, pending, succeeded, failed] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const messages = { available, unknown, pending, succeeded, failed };
  const client = useQueryClient();
  const [id, setId] = useState('');
  const query = useQuery({
    queryKey: ['returns', provider, id],
    queryFn: ({ signal }) =>
      api(schema, session, `/returns?provider=${provider}${id ? `&id=${encodeURIComponent(id)}` : ''}`, {
        signal,
      }),
  });
  const change = useMutation({
    mutationFn: ({ order, reason }: { order: string; reason?: string }) =>
      api(
        result,
        session,
        `/returns/${order}/${reason === undefined ? 'check' : 'start'}?provider=${provider}`,
        post({ reason })
      ),
    onSettled: () => client.invalidateQueries(),
  });
  if (!query.error && !query.data?.enabled) return null;
  const busy = change.isPending || query.isFetching;
  return (
    <details>
      <summary>{title.replace('Stripe', name)}</summary>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          const next = String(new FormData(e.currentTarget).get('id')).trim();
          if (next === id) query.refetch();
          else setId(next);
        }}
      >
        <label>
          {label}
          <input name="id" maxLength={36} />
        </label>
        <button type="submit" disabled={busy}>
          {search}
        </button>
      </form>
      {query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : !query.data?.items.length ? (
        <p>{t.empty}</p>
      ) : (
        query.data.items.map((row) => (
          <details key={row.id}>
            <summary>
              {row.email} · ¥{formatCny(BigInt(row.cents))} · {messages[row.state]}
            </summary>
            <p>
              <code>{row.id}</code> · {new Date(row.at).toLocaleString(lang)}
            </p>
            {row.reason && (
              <p>
                {why} · {row.reason}
              </p>
            )}
            {row.receipt && <code>{row.receipt}</code>}
            {row.id === change.variables?.order && change.error && (
              <p role="alert">{t[issue(change.error)]}</p>
            )}
            {row.state === 'available' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  change.mutate({
                    order: row.id,
                    reason: String(new FormData(e.currentTarget).get('reason')),
                  });
                }}
              >
                <label>
                  {why}
                  <input name="reason" required maxLength={240} />
                </label>
                <label>
                  <input type="checkbox" required />
                  {warning}
                </label>
                <button type="submit" disabled={busy}>
                  {start}
                </button>
              </form>
            )}
            {(row.state === 'pending' || row.state === 'unknown') && (
              <button type="button" disabled={busy} onClick={() => change.mutate({ order: row.id })}>
                {check}
              </button>
            )}
          </details>
        ))
      )}
    </details>
  );
}
