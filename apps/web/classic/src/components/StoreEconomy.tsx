import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { currentBranch } from '../api/branch';
import { getAuthScope } from '../api/http';
import { partnerships } from '../api/partnerships';
import { useEconomyText } from '../i18n/economy';
import { useMarketText } from '../i18n/market';
import { decimal } from '../lib/market-pricing';

function signed(amount: bigint) {
  return amount < 0n ? `−${decimal(-amount)}` : decimal(amount);
}

export function StoreEconomy({ branch }: { branch: boolean }) {
  const t = useEconomyText(),
    market = useMarketText();
  const [open, setOpen] = useState(false),
    [days, setDays] = useState(30);
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['partnerships', getAuthScope(), branch ? currentBranch()?.id : undefined, 'economy', days],
    queryFn: ({ signal }) => partnerships(branch).economy(days, signal),
    enabled: open,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const revenue = data ? BigInt(data.sales) + BigInt(data.feeIncome) + BigInt(data.tierIncome) : 0n;
  const profit = data ? BigInt(data.profit) : 0n;
  const ratio =
    revenue > 0n
      ? `${signed((profit * 10000n + (profit < 0n ? -1n : 1n) * (revenue / 2n)) / revenue)}%`
      : '—';
  const labels = { ...t, available: market.funds, receivable: market.receivable, payable: market.payable };
  const groups = [
    [
      'period',
      [
        'sales',
        'reversed',
        'feeIncome',
        'tierIncome',
        'merchandise',
        'processing',
        'fees',
        'commission',
        'marketing',
        'support',
        'profit',
        'ratio',
      ],
    ],
    ['cash', ['topups', 'returns', 'payouts', 'procurement']],
    ['current', ['available', 'frozen', 'feeHold', 'receivable', 'payable', 'affected', 'gap']],
  ] as const;
  return (
    <details
      data-store-economy
      className="rounded-xl border border-[var(--border-color)] p-4 space-y-3"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t.title}</summary>
      {open && (
        <>
          <div className="flex flex-wrap gap-3 items-center">
            <label className="flex items-center gap-2">
              {t.range}
              <select
                className="acct-input text-xs"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                {[7, 30, 90].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="acct-btn-secondary"
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              {market.refresh}
            </button>
            {data && (
              <span>
                {data.from} – {data.to} UTC
              </span>
            )}
          </div>
          {isError ? (
            <p role="alert" style={{ color: 'var(--danger)' }}>
              {market.failed}
            </p>
          ) : (
            data && (
              <div aria-busy={isFetching} className="space-y-3">
                <p style={{ color: 'var(--ink-secondary)' }}>{t.hint}</p>
                {groups.map(([group, keys]) => (
                  <section key={group} className="space-y-2">
                    <h4 className="font-semibold">{t[group]}</h4>
                    <dl className="grid sm:grid-cols-2 gap-2">
                      {keys.map((key) => (
                        <div
                          className="flex flex-wrap items-baseline gap-2 justify-between rounded-xl bg-[var(--bg-subtle)] p-3 min-w-0"
                          key={key}
                        >
                          <dt>{labels[key]}</dt>
                          <dd
                            className="font-mono-num font-semibold break-all"
                            style={{
                              color:
                                (key === 'profit' && profit < 0n) || (key === 'gap' && BigInt(data.gap) > 0n)
                                  ? 'var(--danger)'
                                  : undefined,
                            }}
                          >
                            {key === 'ratio'
                              ? ratio
                              : key === 'affected'
                                ? data.affected
                                : `¥${signed(BigInt(data[key]))}`}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}
                <p style={{ color: 'var(--ink-secondary)' }}>{t.gapHint}</p>
              </div>
            )
          )}
        </>
      )}
    </details>
  );
}
