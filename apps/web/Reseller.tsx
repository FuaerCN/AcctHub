import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { askDecision } from './decision';
import { Notice, type Props } from './fields';
import { api, issue } from './shop';

type Copy = {
  title: string;
  hint: string;
  create: string;
  revoke: string;
  ask: string;
  hide: string;
  once: string;
  retry: string;
};
const texts: Record<string, Copy> = {
  'zh-CN': {
    title: '分销 API',
    hint: '仅限服务端保管。此密钥可使用你的钱包购买并领取商品。',
    create: '签发密钥',
    revoke: '撤销密钥',
    ask: '撤销后，使用此密钥的服务将无法继续调用。确定撤销？',
    hide: '已保存，隐藏密钥',
    once: '仅展示一次，请立即存入密钥管理器。',
    retry: '超时后请复用原请求号，避免重复购买。',
  },
  'zh-TW': {
    title: '分銷 API',
    hint: '僅限伺服器端保管。此金鑰可使用你的錢包購買並領取商品。',
    create: '簽發金鑰',
    revoke: '撤銷金鑰',
    ask: '撤銷後，使用此金鑰的服務將無法繼續呼叫。確定撤銷？',
    hide: '已儲存，隱藏金鑰',
    once: '僅顯示一次，請立即存入金鑰管理器。',
    retry: '逾時後請重用原請求編號，避免重複購買。',
  },
  en: {
    title: 'Reseller API',
    hint: 'Keep this key on your server. It can spend your wallet balance and claim goods.',
    create: 'Issue key',
    revoke: 'Revoke key',
    ask: 'Services using this key will stop working. Revoke it?',
    hide: 'Saved, hide key',
    once: 'Shown only once. Save it in a secret manager now.',
    retry: 'Reuse the request ID after a timeout to avoid a second purchase.',
  },
  ja: {
    title: '販売代理 API',
    hint: 'サーバーのみで保管してください。残高を使用して購入・受取ができます。',
    create: 'キーを発行',
    revoke: 'キーを失効',
    ask: 'このキーを使うサービスは停止します。失効しますか？',
    hide: '保存済み、非表示',
    once: '表示は一度だけです。安全な場所に保存してください。',
    retry: 'タイムアウト時は同じリクエスト ID を使用してください。',
  },
  ko: {
    title: '리셀러 API',
    hint: '서버에서만 보관하세요. 지갑 잔액으로 상품 구매와 수령이 가능합니다.',
    create: '키 발급',
    revoke: '키 폐기',
    ask: '이 키를 사용하는 서비스가 중지됩니다. 폐기할까요?',
    hide: '저장 완료, 키 숨김',
    once: '한 번만 표시됩니다. 비밀 관리 도구에 저장하세요.',
    retry: '중복 구매를 막기 위해 시간 초과 시 같은 요청 ID를 사용하세요.',
  },
};
const batch: Record<string, string> = {
  'zh-CN':
    '余额按人民币分返回。每批最多 20 份，整批付款并领取，失败全部回滚。按批次请求号查单可核对每份交付结果。',
  'zh-TW':
    '餘額以人民幣分回傳。每批最多 20 份，整批付款並領取，失敗全部回滾。按批次請求編號查詢每份交付結果。',
  en: 'Balances are in CNY cents. Up to 20 units per batch. Payment and delivery succeed or roll back together. Look up the batch request ID for each delivery.',
  ja: '残高は人民元の分単位です。一括購入は最大20件で、支払いと受領は全件一括で確定または取消となります。リクエストIDで各納品を確認できます。',
  ko: '잔액은 위안화의 펀 단위입니다. 한 번에 최대 20개까지 결제와 수령이 함께 처리되며 실패하면 모두 취소됩니다. 요청 ID로 항목별 결과를 확인하세요.',
};
export function Reseller({ session, t, lang }: Props & { lang: string }) {
  const w = texts[lang] ?? texts.en;
  const client = useQueryClient();
  const path = '/agent/key';
  const refresh = () => client.invalidateQueries({ queryKey: ['reseller-key'] });
  const status = useQuery({
    queryKey: ['reseller-key'],
    queryFn: ({ signal }) =>
      api(z.object({ active: z.object({ id: z.uuid(), issued: z.string() }).nullable() }), session, path, {
        signal,
      }),
  });
  const create = useMutation({
    gcTime: 0,
    mutationFn: () => api(z.object({ id: z.uuid(), key: z.string() }), session, path, { method: 'POST' }),
    onSettled: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(z.object({ ok: z.literal(true) }), session, `${path}/${id}`, { method: 'DELETE' }),
    onSuccess: () => create.reset(),
    onSettled: refresh,
  });
  const active = status.data?.active;
  return (
    <article>
      <h2>{w.title}</h2>
      <p>{w.hint}</p>
      {status.error ? (
        <p role="alert">
          {t[issue(status.error)]}
          <button type="button" onClick={refresh}>
            {t.retry}
          </button>
        </p>
      ) : !status.data ? (
        <p>{t.busy}</p>
      ) : active ? (
        <>
          <small>
            {active.id} · {new Date(active.issued).toLocaleString(lang)}
          </small>
          <button
            type="button"
            className="plain"
            disabled={revoke.isPending}
            onClick={async () => {
              if (await askDecision(w.ask)) revoke.mutate(active.id);
            }}
          >
            {w.revoke}
          </button>
        </>
      ) : (
        <button
          type="button"
          disabled={create.isPending}
          onClick={() => {
            revoke.reset();
            create.mutate();
          }}
        >
          {w.create}
        </button>
      )}
      {create.data && (!status.data || active?.id === create.data.id) && (
        <>
          <label>
            {w.once}
            <input readOnly value={create.data.key} onFocus={(e) => e.target.select()} />
          </label>
          <button type="button" onClick={() => create.reset()}>
            {w.hide}
          </button>
        </>
      )}
      <Notice result={create} t={t} />
      <Notice result={revoke} t={t} />
      <pre style={{ overflowX: 'auto' }}>
        {
          'GET  /api/reseller/v1/balance\nGET  /api/reseller/v1/products\nPOST /api/reseller/v1/orders\nGET  /api/reseller/v1/orders/:requestId\nPOST /api/reseller/v1/batches\nGET  /api/reseller/v1/batches/:requestId'
        }
      </pre>
      <small>{w.retry}</small>
      <p>{batch[lang] ?? batch.en}</p>
    </article>
  );
}
