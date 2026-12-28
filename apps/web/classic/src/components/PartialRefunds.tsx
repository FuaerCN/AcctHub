import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { getAuthScope } from '../api/http';
import { partialApi } from '../api/partial-refunds';
import { useI18n } from '../i18n';
import { refundText } from '../i18n/partial-refunds';
import { decimal, minorUnits } from '../lib/market-pricing';
import { previewRefund, refundedRoutes } from '../lib/refund-split';
import { openConfirm } from './ConfirmDialog';

const money = (n: string | bigint) => `¥${decimal(n)}`;
const muted = { color: 'var(--ink-muted)' };
type Props = { id: string; admin?: boolean; token?: string };

export function PartialRefunds({ id, admin = false, token }: Props) {
  const { locale } = useI18n();
  const t = refundText[locale],
    client = useQueryClient(),
    scope = getAuthScope();
  const [value, setValue] = useState(''),
    [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false),
    [unknown, setUnknown] = useState('');
  const running = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const same = () => mounted.current && scope === getAuthScope();
  const key = ['partial-refunds', id, admin, scope];
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => partialApi.read(id, signal, token),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const paid = refundedRoutes(data?.history ?? []);
  const amount = minorUnits(value),
    split = data && previewRefund(data, paid, amount);
  const blocked = busy || query.isFetching;
  const pending = data?.history.some((r) => r.state === 'pending');
  async function refresh() {
    const result = await query.refetch();
    if (result.isSuccess) {
      setValue('');
      setReason('');
      setUnknown('');
    }
  }
  async function apply(original?: string) {
    if (!admin || running.current || blocked || !data || query.isError || !same()) return;
    if (!original && (!data.canRefund || pending || !amount || !split || reason.trim().length < 3 || unknown))
      return;
    running.current = true;
    setBusy(true);
    const requestId = original ?? crypto.randomUUID();
    try {
      if (!original && amount && split) {
        if (
          !(await openConfirm({
            title: `${t.submit} · ${money(amount)}`,
            description: t.confirm,
            detail: [id, `${t.split} · ${money(split.wallet)} / ${money(split.channel)}`, reason.trim()].join(
              '\n'
            ),
            tone: 'danger',
            confirmLabel: t.submit,
          })) ||
          !same()
        )
          return;
      }
      const result = original
        ? await partialApi.check(original)
        : await partialApi.request(id, {
            requestId,
            cents: String(amount),
            expectedRefunded: data.refunded,
            reason: reason.trim(),
          });
      if (!same()) return;
      client.setQueryData(key, result);
      setUnknown('');
      setReason('');
      setValue('');
      void client.invalidateQueries({ queryKey: ['admin', 'finance'] });
      void client.invalidateQueries({ queryKey: ['admin', 'overview'] });
    } catch {
      if (same()) setUnknown(requestId);
    } finally {
      running.current = false;
      if (same()) setBusy(false);
    }
  }
  if (!admin && data && !data.history.length && !query.isError) return null;
  // 原有整单冲正记录不等于原路退款到账，继续由整单退款队列展示。
  if (data && data.total === data.refunded && paid.wallet + paid.channel === 0n && !pending && !query.isError)
    return admin ? <p style={muted}>{t.unavailable}</p> : null;
  return (
    <section
      className="rounded-xl border border-[var(--border-color)] p-4 space-y-3 text-xs break-words"
      data-partial-refunds={id}
      aria-busy={blocked}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{admin ? t.title : t.summary}</h3>
        <button
          type="button"
          className="acct-btn-secondary"
          disabled={blocked}
          onClick={() => void refresh()}
        >
          {blocked ? t.working : t.refresh}
        </button>
      </header>
      {unknown && (
        <p role="alert" className="text-[var(--danger)]">
          {t.unknown} <span className="break-all">{unknown}</span>
        </p>
      )}
      {query.isError ? (
        <p role="alert">{t.error}</p>
      ) : (
        data && (
          <>
            <dl className="grid gap-3 grid-cols-2 md:grid-cols-3">
              {(
                [
                  'total',
                  'refunded',
                  'held',
                  'wallet',
                  'channel',
                  ...(admin ? (['available'] as const) : []),
                ] as const
              ).map((k) => (
                <div key={k} className="min-w-0 rounded-xl p-3 bg-[var(--bg-subtle)]">
                  <dt style={muted}>
                    {t[k]} {k === 'channel' && data.provider}
                  </dt>
                  <dd className="font-mono-num font-semibold mt-1 break-all" data-refund-amount={k}>
                    {money(k === 'channel' || k === 'wallet' ? paid[k] : data[k])}
                  </dd>
                </div>
              ))}
            </dl>
            {admin && data.canRefund && !pending && !unknown && (
              <form
                noValidate
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void apply();
                }}
              >
                <fieldset disabled={blocked} className="grid sm:grid-cols-3 gap-3 min-w-0">
                  <label className="min-w-0">
                    {t.amount}
                    <input
                      name="amount"
                      autoComplete="off"
                      inputMode="decimal"
                      className="acct-input mt-1 w-full min-w-0"
                      maxLength={13}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                  <label className="sm:col-span-2 min-w-0">
                    {t.reason}
                    <input
                      name="reason"
                      className="acct-input mt-1 w-full min-w-0"
                      autoComplete="off"
                      maxLength={200}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                    <span className="block mt-1" style={muted}>
                      {t.hint}
                    </span>
                  </label>
                </fieldset>
                {split ? (
                  <p role="status">
                    {t.preview} · {t.split} · {money(split.wallet)} / {money(split.channel)}
                  </p>
                ) : (
                  value && <p role="alert">{t.invalid}</p>
                )}
                <button
                  type="submit"
                  className="acct-btn-primary"
                  disabled={!split || blocked || reason.trim().length < 3}
                >
                  {t.submit}
                </button>
              </form>
            )}
            {admin && !data.canRefund && !pending && (
              <p style={muted}>
                {data.total === data.refunded && data.total !== '0' ? t.done : t.unavailable}
              </p>
            )}
            <ol className="divide-y divide-[var(--border-color)] max-h-96 overflow-y-auto">
              {data.history.map((r) => (
                <li key={r.requestId} className="space-y-2 py-3" data-refund-request={r.requestId}>
                  <div className="flex flex-wrap items-center gap-2">
                    <strong
                      style={{
                        color:
                          r.state === 'succeeded'
                            ? 'var(--success)'
                            : r.state === 'pending'
                              ? 'var(--warning)'
                              : 'var(--danger)',
                      }}
                    >
                      {t[r.state]} · {money(r.cents)}
                    </strong>
                    <span>
                      {t.split} · {money(r.wallet)} / {money(r.channel)}
                    </span>
                    <time style={muted} dateTime={r.created}>
                      {new Date(r.created).toLocaleString(locale)}
                    </time>
                  </div>
                  <p className="break-all">{r.reason}</p>
                  <p style={muted} className="font-mono-num break-all">
                    {r.requestId}
                  </p>
                  {r.state === 'failed' && <p>{admin ? t.adminFailed : t.failedHint}</p>}
                  {admin && r.state === 'pending' && (
                    <div className="flex flex-wrap gap-2 items-center">
                      <span>{t.verify}</span>
                      <button
                        type="button"
                        className="acct-btn-secondary"
                        disabled={blocked}
                        onClick={() => void apply(r.requestId)}
                      >
                        {t.check}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </>
        )
      )}
    </section>
  );
}
