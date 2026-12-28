import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getAuthScope } from '../../api/http';
import { operatingFunds } from '../../api/operating-funds';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import { decimal } from '../../lib/market-pricing';
import { queryKeys } from '../../queries/query-keys';

const breakdown = ['procurement', 'fees', 'adjustments'] as const;
const metrics = ['available', ...breakdown] as const;
const muted = { color: 'var(--ink-muted)' };

export function AgentOperatingFunds({ agentId }: { agentId: number }) {
  const t = useAgentI18n();
  const client = useQueryClient();
  const labels = {
    available: t.fundsAvailable,
    procurement: t.fundsProcurement,
    fees: t.fundsFees,
    adjustments: t.fundsAdjustments,
  };
  // 该接口始终使用上级代理会话。切换工作台时不将当前分店当作资金主体。
  const { data, refetch, isFetching, isError } = useQuery({
    queryKey: ['agent', 'funds', getAuthScope(), agentId],
    queryFn: ({ signal }) => operatingFunds(signal),
    retry: false,
  });
  return (
    <section
      className="paper-card rounded-2xl p-5 sm:p-6 space-y-4 text-xs"
      data-agent-funds
      aria-busy={isFetching}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-editorial text-xl font-semibold">{t.fundsTitle}</h2>
        <button
          className="acct-btn-secondary"
          type="button"
          disabled={isFetching}
          onClick={async () => {
            await refetch();
            await client.invalidateQueries({ queryKey: queryKeys.agentWithdrawals() });
          }}
        >
          {isFetching ? t.fundsLoading : t.fundsRefresh}
        </button>
      </div>
      <p style={muted}>{t.fundsScope}</p>
      {isError ? (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {t.fundsError}
        </p>
      ) : (
        data && (
          <>
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {metrics.map((k) => (
                <div key={k} className="p-3 rounded-xl min-w-0 bg-[var(--bg-subtle)]">
                  <dt style={muted}>{labels[k]}</dt>
                  <dd
                    data-funds-amount={k}
                    className="mt-1 font-mono-num text-lg font-semibold break-all"
                    style={{ color: k === 'available' ? 'var(--success)' : undefined }}
                  >
                    ¥{decimal(data[k])}
                  </dd>
                </div>
              ))}
            </dl>
            <p style={muted}>{t.fundsHint}</p>
            {data.shops.length ? (
              <details className="border-t pt-4 border-[var(--border-color)]">
                <summary className="font-semibold cursor-pointer">
                  {t.fundsDetails} · {data.shops.length}
                </summary>
                <div className="max-h-80 overflow-y-auto divide-y divide-[var(--border-color)] mt-2">
                  {data.shops.map((shop) => (
                    <div
                      key={shop.branch}
                      data-funds-shop={shop.slug}
                      className="py-3 grid gap-2 md:grid-cols-4"
                    >
                      <strong className="min-w-0 break-all">@{shop.slug}</strong>
                      {breakdown.map((k) => (
                        <div className="min-w-0 flex justify-between gap-2 md:block" key={k}>
                          <span style={muted}>{labels[k]}</span>
                          <div className="font-mono-num break-all md:mt-1">¥{decimal(shop[k])}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </details>
            ) : (
              <p style={muted}>{t.fundsEmpty}</p>
            )}
          </>
        )
      )}
    </section>
  );
}
