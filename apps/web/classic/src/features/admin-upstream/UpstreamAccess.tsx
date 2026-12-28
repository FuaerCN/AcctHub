import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { getAuthScope } from '../../api/http';
import { permissionList, switchList, switchSource, toggleAccess } from '../../api/upstream-access';
import { displayBudget, note } from '../../api/upstream-console';
import { openConfirm } from '../../components/ConfirmDialog';
import { useI18n } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';

const words = {
  'zh-CN': [
    '分店外采授权与备用来源',
    '授权外采',
    '撤销授权',
    '尝试备用来源',
    '只对明确未受理的采购单按优先级切换，商品规格和成本必须一致。',
    '未受理',
    '刷新',
  ],
  'zh-TW': [
    '分店外採授權與備用來源',
    '授權外採',
    '撤銷授權',
    '嘗試備用來源',
    '僅對確認未受理的採購單按優先級切換，商品規格和成本必須一致。',
    '未受理',
    '重新整理',
  ],
  en: [
    'Shop procurement and backup sources',
    'Allow procurement',
    'Revoke access',
    'Try backup source',
    'Only explicitly rejected orders may switch to the next supplier with matching specifications and cost.',
    'Rejected',
    'Refresh',
  ],
  ja: [
    '店舗の外部仕入れ権限と予備仕入先',
    '仕入れを許可',
    '許可を取り消す',
    '予備仕入先を試す',
    '明確に拒否された注文のみ、同じ仕様と原価の予備仕入先に優先順で切り替えます。',
    '受付拒否',
    '更新',
  ],
  ko: [
    '매장 외부 구매 권한과 예비 공급처',
    '구매 허용',
    '권한 취소',
    '예비 공급처 시도',
    '접수 거부가 확인된 주문만 동일 규격 및 동일 원가의 예비 공급처로 우선순위에 따라 전환됩니다.',
    '접수 거부',
    '새로 고침',
  ],
};
export function UpstreamAccess({
  onRefresh,
  showToast,
}: {
  onRefresh: () => Promise<void>;
  showToast: (s: string) => void;
}) {
  const t = words[useI18n().locale];
  const aa = useAdminAgentsI18n();
  const scope = getAuthScope();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['upstream-access', scope],
    enabled: open,
    retry: false,
    queryFn: async () => ({ shops: await permissionList(), orders: await switchList() }),
  });
  async function confirmOperation(title: string, description: string, work: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try {
      if (
        !(await openConfirm({ title, description, confirmLabel: title, tone: 'accent' })) ||
        scope !== getAuthScope()
      )
        return;
      await work();
      await refetch();
      await onRefresh();
    } catch {
      showToast(aa.domActionFailErr);
    } finally {
      setBusy(false);
      active.current = false;
    }
  }
  return (
    <details
      data-upstream-access=""
      className="paper-card rounded-2xl p-4 text-xs"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="font-semibold cursor-pointer">{t[0]}</summary>
      <div className="mt-3 flex flex-wrap gap-3 items-center justify-between">
        <span role="status">{isError ? aa.domActionFailErr : t[4]}</span>
        <button
          type="button"
          className="acct-btn-secondary"
          disabled={isFetching || busy}
          onClick={() => void refetch()}
        >
          {t[6]}
        </button>
      </div>
      {data?.shops.map((s) => {
        const label = s.enabled ? t[2] : t[1];
        return (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3" key={s.branch}>
            <span className="break-all">{s.slug}</span>
            <button
              type="button"
              className="acct-btn-secondary"
              disabled={busy || isFetching}
              onClick={() =>
                void confirmOperation(label, s.slug, async () => {
                  await toggleAccess(s);
                })
              }
            >
              {label}
            </button>
          </div>
        );
      })}
      {data?.orders.map((o) => {
        const label = `${o.title} · ${o.source} · ¥${displayBudget(o.cents)}`;
        return (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3" key={o.id}>
            <span className="break-all">
              {t[5]} · {label} · {o.id}
            </span>
            <button
              type="button"
              className="acct-btn-primary"
              disabled={busy || isFetching}
              onClick={() =>
                void confirmOperation(t[3], label, async () => {
                  const res = await switchSource(o.id);
                  showToast(res.state === 'imported' ? note(7) : res.state === 'rejected' ? t[5] : note(2));
                })
              }
            >
              {t[3]}
            </button>
          </div>
        );
      })}
    </details>
  );
}
