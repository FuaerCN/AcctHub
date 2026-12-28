import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { ok } from './auth';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';
import { type PaymentTarget, paymentRequest } from './tender';

const words = {
  'zh-CN': [
    'USDT 充值与核对',
    '整数金额',
    '生成报价',
    '按报价精确转账，含四位尾数。核对网络、收款地址和合约后再付款，并提交交易哈希。',
    '地址',
    '合约',
    '确认数',
    '提交交易哈希',
    '待转账',
    '待复核',
    '已入账',
    '已拒绝',
    '截止',
    '交易内事件序号',
    '已独立核实链上成功事件、网络、合约、收款地址、金额和付款人归属',
    '确认入账',
    '拒绝原因',
    '拒绝',
    '已过期，请勿转账。已付款仍可提交哈希。',
  ],
  'zh-TW': [
    'USDT 充值與核對',
    '整數金額',
    '產生報價',
    '請確認網路、地址及合約，按報價精確轉帳至小數四位，並提交交易雜湊。',
    '地址',
    '合約',
    '確認數',
    '提交交易雜湊',
    '待轉帳',
    '待核對',
    '已入帳',
    '已拒絕',
    '截止',
    '交易內事件序號',
    '已核實鏈上成功事件、網路、合約、收款地址、金額和付款人歸屬',
    '確認入帳',
    '拒絕原因',
    '拒絕',
    '已過期，請勿轉帳。已付款仍可提交雜湊。',
  ],
  en: [
    'USDT deposits',
    'Whole units',
    'Get quote',
    'Check the network, address and contract. Send the exact four-decimal amount and submit the transaction hash.',
    'Address',
    'Contract',
    'Confirmations',
    'Submit transaction hash',
    'Open',
    'In review',
    'Credited',
    'Rejected',
    'Expires',
    'Event index within transaction',
    'I verified the successful transfer, network, contract, recipient, amount and payer ownership on chain.',
    'Credit wallet',
    'Reason',
    'Reject',
    'Expired. Do not send. Submit a hash only if already paid.',
  ],
  ja: [
    'USDT 入金と確認',
    '整数金額',
    '見積もり',
    'ネットワーク、アドレス、契約を照合し、小数4桁の金額を正確に送金して取引ハッシュを提出してください。',
    'アドレス',
    '契約',
    '承認数',
    '取引ハッシュを送信',
    '送金待ち',
    '確認中',
    '入金済み',
    '拒否',
    '期限',
    '取引内のイベント番号',
    '送金成功、ネットワーク、契約、受取先、金額、送金者を確認しました',
    '入金確定',
    '理由',
    '拒否',
    '期限切れ。送金せず、送金済みの場合のみハッシュを送信してください。',
  ],
  ko: [
    'USDT 충전 및 확인',
    '정수 금액',
    '견적 생성',
    '네트워크, 주소 및 계약 확인 후 소수점 넷째 자리까지 정확히 송금하고 거래 해시를 제출하세요.',
    '주소',
    '계약',
    '확인 수',
    '거래 해시 제출',
    '송금 대기',
    '검토 중',
    '완료',
    '거절',
    '만료',
    '거래 내 이벤트 번호',
    '성공한 거래, 네트워크, 계약, 수신자, 금액 및 송금인 소유권을 확인했습니다.',
    '충전 확인',
    '사유',
    '거절',
    '만료됨. 송금하지 마세요. 이미 결제한 경우에만 해시를 제출하세요.',
  ],
};
const more = {
  'zh-CN': [
    '链上自动核验',
    '人工核验',
    '重新查链',
    '原路全额退款',
    '确认付款人可接收原地址退款，且不是交易所归集地址。提交将立即冻结对应余额。',
    '退款核验中，余额已冻结',
    '已原路退回',
    '未广播，冻结已解除',
    '固定汇率',
  ],
  'zh-TW': [
    '鏈上自動核驗',
    '人工核驗',
    '重新查鏈',
    '原路全額退款',
    '確認付款人能以原地址收款且並非交易所歸集地址。提交後會凍結對應餘額。',
    '退款核驗中，餘額已凍結',
    '已原路退回',
    '未廣播，已解除凍結',
    '固定匯率',
  ],
  en: [
    'Automatic on-chain check',
    'Manual review',
    'Check chain again',
    'Refund to sender',
    'Confirm the sender can receive a refund at this address and it is not an exchange pool. This will freeze the corresponding balance.',
    'Refund pending, balance held',
    'Refunded to sender',
    'Not broadcast, hold released',
    'Fixed rate',
  ],
  ja: [
    'オンチェーン自動確認',
    '手動確認',
    '再照会',
    '送金元へ全額返金',
    '送金元が取引所の集約口座でなく返金を受け取れることを確認してください。相当額の残高を保留します。',
    '返金確認中・残高保留中',
    '送金元へ返金済み',
    '未送信・保留解除済み',
    '固定レート',
  ],
  ko: [
    '온체인 자동 확인',
    '수동 검토',
    '다시 조회',
    '원래 주소로 전액 환불',
    '원래 주소가 거래소 집금 주소가 아니며 송금인이 환불을 받을 수 있는지 확인하세요. 해당 잔액이 동결됩니다.',
    '환불 확인 중, 잔액 동결',
    '원래 주소로 환불 완료',
    '미전송, 동결 해제',
    '고정 환율',
  ],
};
const schema = z.object({
  custody: z.boolean(),
  networks: z.array(
    z.object({ network: z.string(), cnyRate: z.string(), live: z.boolean(), automatic: z.boolean() })
  ),
  items: z.array(
    z.object({
      id: z.uuid(),
      network: z.string(),
      address: z.string(),
      contract: z.string(),
      required: z.number(),
      units: z.string(),
      cents: z.string(),
      rate: z.string(),
      created: z.string(),
      expires: z.string(),
      own: z.boolean(),
      email: z.string(),
      state: z.enum(['open', 'review', 'paid', 'rejected']),
      hash: z.string().nullable(),
      reason: z.string().nullable(),
      automatic: z.boolean(),
      source: z.string(),
      payer: z.string().nullable(),
      refund: z.enum(['unknown', 'paid', 'failed']).nullable(),
      refundHash: z.string().nullable(),
    })
  ),
});
const fixed = (s: string) => `${s.slice(0, -4)}.${s.slice(-4)}`;

export function Usdt({ session, t, lang, target }: Props & { lang: string; target?: PaymentTarget }) {
  const [auto, manual, check, refund, confirm, held, returned, failed, fixedRate] =
    more[lang as keyof typeof more] ?? more.en;
  const [
    heading,
    whole,
    quote,
    hint,
    address,
    contract,
    confirmations,
    proof,
    open,
    review,
    paid,
    rejected,
    until,
    index,
    verified,
    credit,
    why,
    reject,
    expired,
  ] = words[lang as keyof typeof words] ?? words.en;
  const client = useQueryClient();
  const requestId = useRef(crypto.randomUUID());
  const q = useQuery({
    queryKey: ['usdt'],
    queryFn: ({ signal }) => api(schema, session, '/usdt', { signal }),
    refetchInterval: import.meta.env.MODE === 'demo' ? false : 30000,
  });
  const change = useMutation({
    mutationFn: async ({ path, data }: { path: string; data: object }) => {
      if (target && path === 'quote' && 'network' in data) {
        const network = String(data.network);
        const request = await paymentRequest(session, target, 'usdt', network);
        return api(ok, session, '/usdt/quote', post({ ...request, network }));
      }
      return api(ok, session, `/usdt/${path}`, post(data));
    },
    onSuccess: () => {
      requestId.current = crypto.randomUUID();
      return client.invalidateQueries();
    },
  });
  if (q.error) return <p role="alert">{t[issue(q.error)]}</p>;
  if (!q.data || (!q.data.items.length && !q.data.networks.length)) return null;
  return (
    <details>
      <summary>{target ? 'USDT' : heading}</summary>
      <p>{hint}</p>
      {!!q.data.networks.length && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            change.mutate({
              path: 'quote',
              data: {
                network: f.get('network'),
                whole: Number(f.get('whole')),
                requestId: requestId.current,
              },
            });
          }}
        >
          <select name="network" aria-label="USDT">
            {q.data.networks.map((n) => (
              <option key={n.network} value={n.network}>
                {n.network} · {n.live ? 'CoinGecko' : `¥${n.cnyRate}`} · {n.automatic ? auto : manual}
              </option>
            ))}
          </select>
          {target ? (
            <strong>
              {t.totalDue} ¥{formatCny(BigInt(target.cents))}
            </strong>
          ) : (
            <label>
              {whole} (USDT)
              <input type="number" name="whole" min={1} max={100000} required />
            </label>
          )}
          <button type="submit" disabled={change.isPending}>
            {quote}
          </button>
        </form>
      )}
      <Notice result={change} t={t} />
      {q.data.items.map((r) => (
        <article key={r.id}>
          <strong>
            {r.network} · {fixed(r.units)} USDT → ¥{formatCny(BigInt(r.cents))}
          </strong>
          <p>
            {r.source === 'coingecko' ? 'CoinGecko' : fixedRate} · {r.automatic ? auto : manual}
          </p>
          {r.refund && (
            <p role="status">
              {{ unknown: held, paid: returned, failed }[r.refund]}{' '}
              {r.refundHash && <code>{r.refundHash}</code>}
            </p>
          )}
          {!r.own && q.data?.custody && r.state === 'paid' && r.payer && !r.refund && (
            <button
              type="button"
              disabled={change.isPending}
              onClick={async () => {
                if (await askDecision(`${confirm}\n${r.network} · ${fixed(r.units)} USDT\n${r.payer}`))
                  change.mutate({ path: 'refund', data: { id: r.id } });
              }}
            >
              {refund}
            </button>
          )}
          <p>
            {{ open, review, paid, rejected }[r.state]} · ¥{fixed(r.rate)}/USDT · {confirmations} ≥{' '}
            {r.required}
          </p>
          <p>
            {r.email} · {r.created} · {until} {r.expires}
          </p>
          {r.reason && <p>{r.reason}</p>}
          {r.hash && (
            <p>
              TXID <code>{r.hash}</code>
            </p>
          )}
          {r.state === 'open' && Date.parse(r.expires) <= Date.now() ? (
            <p role="alert">{expired}</p>
          ) : (
            (r.state === 'open' || r.state === 'review') && (
              <>
                <p>
                  {address} <code>{r.address}</code>
                </p>
                <p>
                  {contract} <code>{r.contract}</code>
                </p>
              </>
            )
          )}
          {r.state === 'open' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                change.mutate({
                  path: 'proof',
                  data: { id: r.id, hash: new FormData(e.currentTarget).get('hash') },
                });
              }}
            >
              <label>
                TXID
                <input name="hash" pattern="(0x)?[0-9A-Fa-f]{64}" required />
              </label>
              <button type="submit" disabled={change.isPending}>
                {proof}
              </button>
            </form>
          )}
          {!r.own && r.state === 'review' && (
            <>
              {r.automatic ? (
                <button
                  type="button"
                  disabled={change.isPending}
                  onClick={() => change.mutate({ path: 'recheck', data: { id: r.id } })}
                >
                  {check}
                </button>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    change.mutate({
                      path: 'review',
                      data: {
                        id: r.id,
                        action: 'confirm',
                        amount: f.get('amount'),
                        eventIndex: Number(f.get('index')),
                        confirmations: Number(f.get('count')),
                        at: new Date(`${f.get('at')}Z`).toISOString(),
                      },
                    });
                  }}
                >
                  <label>
                    USDT
                    <input name="amount" required pattern="[0-9]+\.[0-9]{4}" />
                  </label>
                  <label>
                    UTC
                    <input name="at" type="datetime-local" step={1} required />
                  </label>
                  <label>
                    {index}
                    <input name="index" type="number" min={0} required />
                  </label>
                  <label>
                    {confirmations}
                    <input name="count" type="number" min={r.required} required />
                  </label>
                  <label>
                    <input type="checkbox" required />
                    {verified}
                  </label>
                  <button type="submit" disabled={change.isPending}>
                    {credit}
                  </button>
                </form>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  change.mutate({
                    path: 'review',
                    data: { id: r.id, action: 'reject', reason: new FormData(e.currentTarget).get('reason') },
                  });
                }}
              >
                <label>
                  {why}
                  <input name="reason" required maxLength={250} />
                </label>
                <button type="submit" disabled={change.isPending}>
                  {reject}
                </button>
              </form>
            </>
          )}
        </article>
      ))}
    </details>
  );
}
