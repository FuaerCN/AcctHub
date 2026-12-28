import { useMutation, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { yuan } from '../../api/platform';
import { chainProof, currentReceipt, type Receipt } from '../../api/recharge.api';
import { fmt, useI18n } from '../../i18n';
import { useCommonModalsI18n } from '../../i18n/namespaces/common-modals';
import { openDialogModal } from '../../lib/uiHelpers';

const texts = {
  'zh-CN': [
    '待核验，请勿重复支付',
    '支付已关闭',
    '提交交易哈希',
    '代币合约',
    '确认数',
    '核验未通过',
    '最近充值',
    '付款截止时间',
  ],
  'zh-TW': [
    '待核驗，請勿重複付款',
    '付款已關閉',
    '提交交易雜湊',
    '代幣合約',
    '確認數',
    '核驗未通過',
    '最近儲值',
    '付款截止時間',
  ],
  en: [
    'Verification pending. Do not pay twice.',
    'Payment closed',
    'Submit transaction hash',
    'Token contract',
    'Confirmations',
    'Rejected',
    'Recent top-ups',
    'Pay by',
  ],
  ja: [
    '確認中。重複して支払わないでください。',
    '受付終了',
    '取引ハッシュを送信',
    'トークン契約',
    '承認数',
    '却下',
    '最近の入金',
    '支払期限',
  ],
  ko: [
    '확인 중입니다. 중복 결제하지 마세요.',
    '결제 종료',
    '거래 해시 제출',
    '토큰 계약',
    '확인 수',
    '거절됨',
    '최근 충전',
    '결제 기한',
  ],
};
const button =
  'block w-full text-center px-4 py-2.5 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50';
const accent = { backgroundColor: 'var(--accent)', color: '#FAF9F5' };

function useLabels() {
  const { locale } = useI18n();
  const m = useCommonModalsI18n();
  const words = texts[locale];
  const states: Record<Receipt['state'], string> = {
    unknown: words[0],
    review: words[0],
    closed: words[1],
    rejected: words[5],
    paid: m.cshTitlePaid,
    open: m.cshTitlePending,
    pending: m.cshTitlePending,
    expired: m.cshTitleExpired,
  };
  return { words, m, states, locale };
}

export function RecentRecharges({ items, select }: { items: Receipt[]; select: (item: Receipt) => void }) {
  const { words, states } = useLabels();
  if (!items.length) return null;
  return (
    <section className="paper-card rounded-2xl p-5 space-y-2">
      <h2 className="font-editorial text-xl font-semibold">{words[6]}</h2>
      <div className="max-h-80 overflow-y-auto">
        {items.map((item) => (
          <button
            key={`${item.method}-${item.id}`}
            type="button"
            className="flex w-full py-3 gap-2 text-xs border-b cursor-pointer justify-between flex-wrap"
            style={{ borderColor: 'var(--border-color)' }}
            onClick={() => select(item)}
          >
            <span className="font-mono-num">
              {item.method} · {item.id.slice(0, 8)} · ¥{yuan(item.cents).toFixed(2)}
            </span>
            <span style={{ color: item.state === 'paid' ? 'var(--success)' : 'var(--accent)' }}>
              {states[item.state]}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

export function RechargeReceipt({
  initial,
  onClose,
  onPaid,
}: {
  initial: Receipt;
  onClose: () => void;
  onPaid: () => void;
}) {
  const { m, states, words, locale } = useLabels();
  const dialog = useRef<HTMLDialogElement>(null);
  const notified = useRef(false);
  const [item, setItem] = useState(initial);
  const active = ['pending', 'open', 'review', 'unknown'].includes(item.state);
  const check = useMutation({
    mutationFn: async (hash?: string) => {
      if (hash) await chainProof(item.id, hash);
      return currentReceipt(item, true);
    },
    onSuccess: setItem,
  });
  const poll = useQuery({
    queryKey: ['account', 'receipt', item.method, item.id],
    queryFn: ({ signal }) => currentReceipt(item, false, signal),
    enabled: active && !check.isPending,
    refetchInterval: 3000,
    retry: false,
    gcTime: 0,
  });
  useEffect(() => {
    const latest = poll.data;
    if (latest && latest.state !== item.state && active && !check.isPending) {
      if (item.state === 'review' && latest.state === 'open') return;
      setItem((previous) => ({ ...previous, state: latest.state, chain: latest.chain }));
    }
  }, [poll.data, item.state, active, check.isPending]);
  useEffect(() => {
    if (item.state === 'paid' && !notified.current) {
      notified.current = true;
      onPaid();
    }
  }, [item.state, onPaid]);
  useEffect(() => {
    if (dialog.current) openDialogModal(dialog.current);
  }, []);
  const chain = item.chain;
  const expired = chain && Date.parse(chain.expires) <= Date.now() && item.state === 'open';
  const qr = active && !expired ? item.qr || (chain && item.state === 'open' ? chain.address : '') : '';
  const image = useQuery({
    queryKey: ['account', 'receipt-qr', qr],
    enabled: !!qr,
    queryFn: () => QRCode.toDataURL(qr, { width: 224 }),
    gcTime: 0,
  });
  const units = chain
    ? `${BigInt(chain.units) / 10000n}.${(BigInt(chain.units) % 10000n).toString().padStart(4, '0')}`
    : '';
  return (
    <dialog ref={dialog} onClose={onClose} className="acct-dialog" aria-label={m.cshDialogAria}>
      <div className="space-y-4 p-6 text-xs">
        <div className="flex justify-between items-center">
          <div>
            <span className="font-mono-num uppercase tracking-wider" style={{ color: 'var(--accent)' }}>
              ASYNC CHECKOUT · {item.method}
            </span>
            <h2 className="font-editorial text-xl font-semibold mt-1">
              {expired ? m.cshTitleExpired : states[item.state]}
            </h2>
          </div>
          <button
            type="button"
            className="cursor-pointer p-2"
            aria-label={m.cshCloseAria}
            onClick={() => dialog.current?.close()}
          >
            <X className="size-4" />
          </button>
        </div>
        <p className="font-mono-num break-all">
          {m.cshIntentNoPrefix}
          {item.id}
        </p>
        <strong className="block font-mono-num text-2xl">
          {chain ? `${units} USDT` : `¥${yuan(item.cents).toFixed(2)}`}
        </strong>
        {image.data && qr && <img className="mx-auto max-w-full" src={image.data} alt={m.cshQrAlt} />}
        {active && item.url && (
          <a className={button} style={accent} target="_blank" rel="noopener noreferrer" href={item.url}>
            {m.cshGoPayBtn}
          </a>
        )}
        {active && item.form && (
          <form method="post" action={item.form.action} target="_blank" rel="noopener noreferrer">
            {Object.entries(item.form.fields).map(([name, value]) => (
              <input key={name} type="hidden" name={name} value={value} />
            ))}
            <button className={button} style={accent} type="submit">
              {m.cshGoPayBtn}
            </button>
          </form>
        )}
        {chain && (
          <div className="space-y-2 break-all">
            <p>{fmt(m.cshUsdtHint, { amount: yuan(item.cents).toFixed(2) })}</p>
            <p>
              {words[7]} · {new Date(chain.expires).toLocaleString(locale)}
            </p>
            <p>
              {words[3]} · {chain.contract}
            </p>
            <p>
              {words[4]} ≥ {chain.required}
            </p>
            {item.state === 'open' && !expired && (
              <p>
                {item.method} {m.cshRecvAddressSuffix} · <code>{chain.address}</code>
              </p>
            )}
            {chain.hash && <p>TXID · {chain.hash}</p>}
            {chain.reason && <p>{chain.reason}</p>}
            {item.state === 'open' && (
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  check.mutate(String(new FormData(e.currentTarget).get('hash')));
                }}
              >
                <input
                  className="acct-input"
                  aria-label="TXID"
                  name="hash"
                  placeholder="TXID"
                  required
                  pattern="(0[xX])?[0-9a-fA-F]{64}"
                />
                <button type="submit" disabled={check.isPending} className={button} style={accent}>
                  {words[2]}
                </button>
              </form>
            )}
          </div>
        )}
        {(check.error || poll.error) && <p role="alert">{m.cshCheckErr}</p>}
        {active && (
          <button
            className={button}
            type="button"
            disabled={check.isPending}
            style={{ backgroundColor: 'var(--bg-subtle)' }}
            onClick={() => check.mutate(undefined)}
          >
            {m.cshCheckBtn}
          </button>
        )}
      </div>
    </dialog>
  );
}
