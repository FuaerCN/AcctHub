import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const locales = {
  'zh-CN': [
    '开发者中心',
    '应用名称',
    '沙箱',
    '正式',
    '商品与库存',
    '钱包余额',
    '下单并付款',
    '查单与退款状态',
    '读取交付内容',
    '提交与查询售后',
    '创建应用',
    '轮换密钥',
    '撤销应用',
    '继续后旧密钥立即失效，是否确认？',
    '只显示一次，60 秒后隐藏。请保存到服务端密钥管理器。',
    '近 24 小时调用 / 失败',
    '最近调用',
    '正式应用需要有效的代理密钥，撤销代理密钥会停用对应应用。沙箱仅使用合成数据。',
    '代理密钥已撤销，请轮换应用密钥。',
    '权限',
    '正式应用会使用真实钱包和库存，是否继续？',
    '订单事件沿用商店的签名回调，投递详情由店铺管理员查看。',
  ],
  'zh-TW': [
    '開發者中心',
    '應用程式名稱',
    '沙箱',
    '正式',
    '商品與庫存',
    '錢包餘額',
    '下單並付款',
    '訂單與退款狀態',
    '讀取交付內容',
    '提交與查詢售後',
    '建立應用程式',
    '輪換金鑰',
    '撤銷應用程式',
    '舊金鑰將立即失效，是否繼續？',
    '只顯示一次，60 秒後隱藏。請存入伺服器端金鑰管理器。',
    '近 24 小時呼叫 / 失敗',
    '最近呼叫',
    '正式應用程式需要有效的代理金鑰，撤銷後相關應用程式會停用。沙箱僅使用模擬資料。',
    '代理金鑰已撤銷，請輪換應用程式金鑰。',
    '權限',
    '正式應用程式會使用真實錢包和庫存，是否繼續？',
    '訂單事件沿用商店的簽章回呼，由管理員查看投遞結果。',
  ],
  en: [
    'Developer center',
    'Application name',
    'Sandbox',
    'Live',
    'Catalog and stock',
    'Wallet balance',
    'Place paid orders',
    'Orders and refund status',
    'Read delivery content',
    'After-sales requests',
    'Create application',
    'Rotate key',
    'Revoke application',
    'The old key will stop working immediately. Continue?',
    'Shown once for 60 seconds. Store in a server-side secret manager.',
    'Calls / errors in 24 hours',
    'Recent calls',
    'Live applications require an active reseller key. Revoking it also disables linked applications. The sandbox uses synthetic data only.',
    'Reseller key revoked. Rotate the application key.',
    'Permissions',
    'Live applications use real funds and inventory. Continue?',
    'Order events use the signed store webhook. A store admin can inspect delivery reports.',
  ],
  ja: [
    '開発者センター',
    'アプリ名',
    'サンドボックス',
    '本番',
    '商品と在庫',
    '残高',
    '注文と決済',
    '注文と返金状況',
    '受取内容の参照',
    'サポートの申請と確認',
    'アプリを作成',
    'キーを更新',
    'アプリを無効化',
    '旧キーはすぐに失効します。続けますか？',
    '一度だけ60秒間表示します。サーバー側の秘密情報管理ツールに保管してください。',
    '24時間の呼び出し / 失敗',
    '最近の呼び出し',
    '本番アプリには有効な代理店キーが必要です。キーの失効時に連携アプリも停止します。サンドボックスは模擬データのみです。',
    '代理店キーが失効しました。アプリキーを更新してください。',
    '権限',
    '本番では実際の残高と在庫を使います。続けますか？',
    '署名付きの店舗通知を使い、配信結果は店舗管理者が確認できます。',
  ],
  ko: [
    '개발자 센터',
    '앱 이름',
    '샌드박스',
    '운영',
    '상품 및 재고',
    '지갑 잔액',
    '주문 및 결제',
    '주문 및 환불 상태',
    '배송 내용 조회',
    '고객 지원 신청 및 조회',
    '앱 만들기',
    '키 교체',
    '앱 해지',
    '기존 키가 즉시 만료됩니다. 계속하시겠습니까?',
    '60초간 한 번만 표시됩니다. 서버 비밀 관리 도구에 저장하세요.',
    '24시간 호출 / 실패',
    '최근 호출',
    '운영 앱은 활성 대리점 키가 필요합니다. 키를 폐기하면 연결 앱도 중지됩니다. 샌드박스는 모의 데이터만 사용합니다.',
    '대리점 키가 만료되었습니다. 앱 키를 교체하세요.',
    '권한',
    '실제 지갑과 재고를 사용합니다. 계속하시겠습니까?',
    '주문 이벤트는 서명된 상점 웹훅을 사용합니다. 관리자가 전달 결과를 확인할 수 있습니다.',
  ],
};
const permissions = ['catalog', 'balance', 'purchase', 'order', 'delivery', 'support'] as const;
const overview = z.object({
  apps: z.array(
    z.object({
      id: z.uuid(),
      label: z.string(),
      sandbox: z.boolean(),
      scopes: z.array(z.enum(permissions)),
      rotated: z.coerce.date(),
      active: z.boolean(),
      total: z.number(),
      errors: z.number(),
    })
  ),
  calls: z.array(
    z.object({
      label: z.string(),
      operation: z.string(),
      status: z.number(),
      at: z.coerce.date(),
      requestId: z.uuid().nullable(),
    })
  ),
});
const issued = z.object({ id: z.uuid(), key: z.string() });
type Action = { action: 'create'; data: FormData } | { action: 'rotate' | 'revoke'; id: string };
export default function Developer({ session, t, lang }: Props & { lang: string }) {
  const w = locales[lang as keyof typeof locales] ?? locales.en;
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [sandbox, setSandbox] = useState(true);
  const list = useQuery({
    queryKey: ['developer'],
    enabled: open,
    queryFn: ({ signal }) => api(overview, session, '/developer', { signal }),
  });
  useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => setKey(''), 60000);
    return () => clearTimeout(timer);
  }, [key]);
  const command = useMutation({
    mutationFn: async (input: Action) => {
      setKey('');
      if (input.action === 'revoke') {
        await api(z.object({ ok: z.literal(true) }), session, `/developer/${input.id}`, { method: 'DELETE' });
        return;
      }
      const result =
        input.action === 'create'
          ? await api(
              issued,
              session,
              '/developer',
              post({ label: input.data.get('label'), scopes: input.data.getAll('scope'), sandbox })
            )
          : await api(issued, session, `/developer/${input.id}/rotate`, post({}));
      setKey(result.key);
    },
    onSettled: async () => {
      await list.refetch();
    },
  });
  return (
    <details
      id="developer"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setKey('');
      }}
    >
      <summary>{w[0]}</summary>
      <p>{w[17]}</p>
      <a href="/api/open/v1/openapi.json" target="_blank" rel="noreferrer">
        OpenAPI 3.1
      </a>
      <p>{w[21]}</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          if (command.isPending || (!sandbox && !(await askDecision(w[20])))) return;
          command.mutate({ action: 'create', data });
        }}
      >
        <label>
          {w[1]}
          <input name="label" required maxLength={64} />
        </label>
        <label>
          <input type="checkbox" checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} />
          {w[2]}
        </label>
        <fieldset>
          <legend>{w[19]}</legend>
          {permissions.map((s, i) => (
            <label key={s}>
              <input type="checkbox" name="scope" value={s} defaultChecked={i === 0} />
              {w[i + 4]}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={command.isPending}>
          {w[10]} · {sandbox ? w[2] : w[3]}
        </button>
      </form>
      {key && open && (
        <>
          <label>
            {w[14]}
            <input readOnly autoComplete="off" value={key} onFocus={(e) => e.target.select()} />
          </label>
          <button type="button" onClick={() => setKey('')}>
            {t.hide}
          </button>
        </>
      )}
      <Notice t={t} result={command} />
      <button type="button" className="plain" disabled={list.isFetching} onClick={() => void list.refetch()}>
        {t.refresh}
      </button>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {list.data?.apps.map((app) => (
        <article key={app.id}>
          <strong>
            {app.label} · {app.sandbox ? w[2] : w[3]}
          </strong>
          <p>{app.scopes.map((s) => w[permissions.indexOf(s) + 4]).join(' · ')}</p>
          <p>
            {w[15]} · {app.total} / {app.errors}
          </p>
          <small>
            {app.rotated.toLocaleString(lang)} · {app.id}
          </small>
          {!app.active && <p role="alert">{w[18]}</p>}
          {(['rotate', 'revoke'] as const).map((action) => (
            <button
              key={action}
              className="plain"
              type="button"
              disabled={command.isPending}
              onClick={async () => {
                if (await askDecision(w[13])) command.mutate({ action, id: app.id });
              }}
            >
              {action === 'rotate' ? w[11] : w[12]}
            </button>
          ))}
        </article>
      ))}
      <h3>{w[16]}</h3>
      {list.data?.calls.map((c) => (
        <p key={`${c.at.toISOString()}:${c.label}:${c.operation}:${c.requestId}`}>
          {c.at.toLocaleString(lang)} · {c.label} · {c.operation} · {c.status} <code>{c.requestId}</code>
        </p>
      ))}
    </details>
  );
}
