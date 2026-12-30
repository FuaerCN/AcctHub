import { useMutation, useQueryClient } from '@tanstack/react-query';
import { getAuthScope } from '../api/http';
import { ordersApi } from '../api/orders.api';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { useI18n } from '../i18n';
import type { OrderRecord } from '../types';
import { openConfirm } from './ConfirmDialog';

export const orderActionLabels = {
  'zh-CN': ['领取', '退款', '领取后无法自助退款。', '确认取消订单并退款？', '操作未确认，请重新查单。'],
  'zh-TW': ['領取', '退款', '領取後無法自助退款。', '確認取消訂單並退款？', '操作未確認，請重新查單。'],
  en: [
    'Claim',
    'Refund',
    'Self-service refunds end after claiming.',
    'Cancel this order and request a refund?',
    'Check the order again to confirm its status.',
  ],
  ja: [
    '受け取る',
    '返金',
    '受取後はセルフ返金できません。',
    '注文を取り消し、返金しますか？',
    '注文状況を再確認してください。',
  ],
  ko: [
    '수령',
    '환불',
    '수령 후 직접 환불할 수 없습니다.',
    '주문을 취소하고 환불하시겠습니까?',
    '주문 상태를 다시 확인하세요.',
  ],
};
export function OrderActions({ row, update }: { row: OrderRecord; update: (next: OrderRecord) => void }) {
  const { locale } = useI18n();
  const words = orderActionLabels[locale];
  const qc = useQueryClient();
  const op = useMutation({
    mutationFn: (action: 'claim' | 'refund') => ordersApi.finish(row.order_no, action),
    onSuccess: (next) => update({ ...next, payment_method: row.payment_method }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['orders', 'history'] });
      void qc.invalidateQueries({ queryKey: ['account'] });
      void invalidateOuterStorefrontQueries({ me: true, catalog: true, bootstrap: false });
    },
  });
  if (row.status !== 'paid' || row.group_buy_session) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(['claim', 'refund'] as const).map((action, i) => (
        <button
          key={action}
          data-action={action}
          type="button"
          className="px-3 py-2 rounded-xl text-xs font-medium cursor-pointer disabled:opacity-50"
          style={{
            backgroundColor: i ? 'var(--bg-subtle)' : 'var(--accent)',
            color: i ? 'var(--ink-primary)' : 'white',
          }}
          disabled={op.isPending || op.isSuccess}
          onClick={async () => {
            const scope = getAuthScope();
            if (
              (await openConfirm({
                title: words[i],
                description: words[i + 2],
                detail: row.product_title,
                confirmLabel: words[i],
                tone: i ? 'danger' : 'accent',
              })) &&
              scope === getAuthScope()
            )
              op.mutate(action);
          }}
        >
          {words[i]}
        </button>
      ))}
      {op.error && <span role="alert">{words[4]}</span>}
    </div>
  );
}
