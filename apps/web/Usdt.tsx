import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { ok } from './auth';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const words = {
  'zh-CN': [
    'USDT 人工核对',
    '整数金额',
    '生成报价',
    '按报价精确转账，含四位尾数。核对网络、收款地址和合约。仅人工核验后入账。',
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
    'USDT 人工核對',
    '整數金額',
    '產生報價',
    '按報價精確轉帳，含四位尾數。核對網路、地址和合約。僅人工確認後入帳。',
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
    'USDT · manual review',
    'Whole units',
    'Get quote',
    'Send the exact four-decimal amount. Check network, address and contract. Credit requires manual review.',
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
    'USDT 手動確認',
    '整数金額',
    '見積もり',
    '小数4桁を含む正確な金額を送金してください。ネットワーク、アドレス、契約を照合し、手動確認後に入金します。',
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
    'USDT 수동 확인',
    '정수 금액',
    '견적 생성',
    '소수점 넷째 자리까지 정확히 송금하세요. 네트워크, 주소 및 계약 확인 후 수동으로 충전됩니다.',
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
const schema = z.object({
  networks: z.array(z.object({ network: z.string(), cnyRate: z.string() })),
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
    })
  ),
});
const fixed = (s: string) => `${s.slice(0, -4)}.${s.slice(-4)}`;

export function Usdt({ session, t, lang }: Props & { lang: string }) {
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
    refetchInterval: 30000,
  });
  const change = useMutation({
    mutationFn: ({ path, data }: { path: string; data: object }) =>
      api(ok, session, `/usdt/${path}`, post(data)),
    onSuccess: () => {
      requestId.current = crypto.randomUUID();
      return client.invalidateQueries();
    },
  });
  if (q.error) return <p role="alert">{t[issue(q.error)]}</p>;
  if (!q.data || (!q.data.items.length && !q.data.networks.length)) return null;
  return (
    <details>
      <summary>{heading}</summary>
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
                {n.network} · ¥{n.cnyRate}
              </option>
            ))}
          </select>
          <label>
            {whole} (USDT)
            <input type="number" name="whole" min={1} max={100000} required />
          </label>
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
