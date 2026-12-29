import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { getAuthScope } from '../../api/http';
import { allocate, operatingFunds } from '../../api/operating-funds';
import { openConfirm } from '../../components/ConfirmDialog';
import { useAgentI18n } from '../../i18n/namespaces/agent';
import { decimal, minorUnits } from '../../lib/market-pricing';
import { queryKeys } from '../../queries/query-keys';

const breakdown = ['procurement', 'fees', 'adjustments'] as const;
const metrics = ['available', ...breakdown] as const;
const muted = { color: 'var(--ink-muted)' };

export function AgentOperatingFunds({ agentId }: { agentId: number }) {
  const t = useAgentI18n();
  const [editing, setEditing] = useState(false),
    [failed, setFailed] = useState(false);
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
                  {failed && <p role="alert">{t.fundsChanged}</p>}
                  {data.shops.map((shop) => (
                    <div
                      key={shop.branch}
                      data-funds-shop={shop.slug}
                      className="py-3 grid gap-2 md:grid-cols-4"
                    >
                      <strong className="min-w-0 break-all">
                        @{shop.slug} · ¥{decimal(shop.available)}
                      </strong>
                      {data.shops.length > 1 && (
                        <form
                          key={shop.revision}
                          className="md:col-span-4 flex flex-wrap gap-3 items-end"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (editing) return;
                            const cents = minorUnits(String(new FormData(e.currentTarget).get('amount')));
                            if (
                              cents === undefined ||
                              cents > BigInt(shop.available) + BigInt(data.available)
                            ) {
                              setFailed(true);
                              return;
                            }
                            setEditing(true);
                            setFailed(false);
                            const scope = getAuthScope();
                            try {
                              if (
                                (await openConfirm({
                                  title: t.fundsSet,
                                  description: shop.slug,
                                  detail: `¥${decimal(shop.available)} → ¥${decimal(cents)}`,
                                  confirmLabel: t.fundsSet,
                                })) &&
                                scope === getAuthScope()
                              ) {
                                await allocate(shop.branch, shop.revision, String(cents));
                                await refetch();
                              }
                            } catch {
                              setFailed(true);
                            } finally {
                              setEditing(false);
                            }
                          }}
                        >
                          <label>
                            {t.fundsAvailable} (¥)
                            <input
                              name="amount"
                              inputMode="decimal"
                              className="block min-w-0 w-full p-2 rounded-xl bg-[var(--bg-subtle)]"
                              defaultValue={decimal(shop.available)}
                            />
                          </label>
                          <button
                            disabled={editing || isFetching}
                            className="acct-btn-secondary"
                            type="submit"
                          >
                            {t.fundsSet}
                          </button>
                        </form>
                      )}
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
