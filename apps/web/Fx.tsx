import { useQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { type Currency, currencies, feed, reference } from '../../packages/fx/quote';
import { api } from './shop';

const labels = {
  'zh-CN': ['参考币种', '仅供参考，实际以人民币结算。汇率时间', '汇率过期或不可用，仅显示人民币。'],
  'zh-TW': ['參考幣別', '僅供參考，實際以人民幣結算。匯率時間', '匯率過期或不可用，僅顯示人民幣。'],
  en: [
    'Reference currency',
    'For reference only. Charged in CNY. Rates as of',
    'Rates expired or unavailable. Showing CNY only.',
  ],
  ja: [
    '参考通貨',
    '参考価格です。決済は人民元です。為替レートの日時',
    'レートが期限切れまたは取得できないため、人民元のみ表示します。',
  ],
  ko: [
    '참고 통화',
    '참고용 가격이며 위안화로 결제됩니다. 환율 기준 시각',
    '환율이 만료되었거나 사용할 수 없어 위안화만 표시합니다.',
  ],
};
type Choice = { code: Currency; rate: string; until: number };
const Selection = createContext<Choice | null>(null);
export function FxProvider({ lang, children }: { lang: string; children: ReactNode }) {
  const [label, note, unavailable] = labels[lang as keyof typeof labels] ?? labels.en;
  const [currency, setCurrency] = useState('CNY');
  const [, redraw] = useState(0);
  const query = useQuery({
    queryKey: ['fx'],
    queryFn: async ({ signal }) => {
      const start = Date.now();
      const data = await api(feed, '', '/fx', { signal });
      return data.status === 'ready' ? { ...data, until: start + data.remainingMs } : data;
    },
    retry: false,
    refetchInterval:
      import.meta.env.MODE === 'demo' ? false : (q) => (q.state.data?.status === 'off' ? false : 30000),
  });
  const data = query.data;
  const until = data?.status === 'ready' ? data.until : 0;
  useEffect(() => {
    if (!until) return;
    const refresh = () => redraw((n) => n + 1);
    const timer = window.setTimeout(refresh, Math.max(0, until - Date.now()));
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [until]);
  const active = data?.status === 'ready' && until > Date.now() ? data.quote : null;
  const options = currencies.filter((c) => active?.rates[c]);
  const code = options.find((c) => c === currency);
  const rate = code && active?.rates[code];
  return (
    <Selection.Provider value={code && rate ? { code, rate, until } : null}>
      {active ? (
        <div className="inline">
          <label>
            {label}
            <select value={code ?? 'CNY'} onChange={(e) => setCurrency(e.target.value)}>
              <option>CNY</option>
              {options.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <small>
            {note} <time dateTime={active.asOf}>{new Date(active.asOf).toLocaleString(lang)}</time>
          </small>
        </div>
      ) : data && data.status !== 'off' ? (
        <small role="status">{unavailable}</small>
      ) : null}
      {children}
    </Selection.Provider>
  );
}
export function FxPrice({ cents }: { cents: string }) {
  const choice = useContext(Selection);
  if (!choice || choice.until <= Date.now()) return null;
  return <small> ≈ {reference(cents, choice.code, choice.rate)}</small>;
}
