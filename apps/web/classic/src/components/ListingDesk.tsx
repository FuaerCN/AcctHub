import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { currentBranch } from '../api/branch';
import { getAuthScope } from '../api/http';
import { listingDesk } from '../api/listings';
import { useListingText } from '../i18n/listings';
import { decimal } from '../lib/market-pricing';
import { toast } from '../lib/toast';
import { openConfirm } from './ConfirmDialog';

const modes = ['first', 'material', 'auto', 'blocked'] as const;
const btn =
  'rounded-xl px-3 py-2 cursor-pointer bg-[var(--bg-subtle)] font-semibold text-xs disabled:opacity-50';
const primary =
  'rounded-xl px-3 py-2 cursor-pointer bg-[var(--accent)] text-white font-semibold text-xs disabled:opacity-50';
function Readiness({ sku, branch, version }: { sku: string; branch: boolean; version: number }) {
  const t = useListingText();
  const query = useQuery({
    queryKey: ['readiness', getAuthScope(), branch ? currentBranch()?.id : null, sku, version],
    queryFn: ({ signal }) => listingDesk(branch).readiness(sku, signal),
    enabled: true,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const result = query.data;
  return (
    <div data-readiness className="mt-3 space-y-2">
      <button type="button" className={btn} disabled={query.isFetching} onClick={() => void query.refetch()}>
        {t.diagnose}
      </button>
      <div role="status" aria-busy={query.isFetching}>
        {query.isError ? (
          <span style={{ color: 'var(--danger)' }}>{t.error}</span>
        ) : (
          result &&
          !query.isFetching && (
            <>
              <strong
                style={{
                  color:
                    result.status === 'stop'
                      ? 'var(--danger)'
                      : result.status === 'ready'
                        ? 'var(--success)'
                        : 'var(--ink-primary)',
                }}
              >
                {t[result.status]}
              </strong>
              {' · '}
              {t[result.instant ? 'instant' : 'manual']} · {t[result.guest ? 'guest' : 'memberOnly']}
              <p className="mt-1">
                {t.stock} {result.stock} · {t.held} {result.held} · {t.capacity} {result.capacity} · {t.fee} ¥
                {decimal(result.fee)}
              </p>
              <ul className="space-y-1 list-disc ps-4 mt-2">
                {[...result.reasons, ...result.warnings].map((k) => (
                  <li key={k}>
                    {t[k]} {k === 'nearExpiry' && result.expiring}
                  </li>
                ))}
              </ul>
              <p className="mt-1" style={{ color: 'var(--ink-secondary)' }}>
                {t.caption}
              </p>
            </>
          )
        )}
      </div>
    </div>
  );
}
export function ListingCheck({ sku, branch = false }: { sku: string; branch?: boolean }) {
  const t = useListingText();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="text-xs mt-1 whitespace-normal break-words"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer" style={{ color: 'var(--accent)' }}>
        {t.diagnose}
      </summary>
      {open && <Readiness sku={sku} branch={branch} version={0} />}
    </details>
  );
}
export function ListingDesk({ branch = false }: { branch?: boolean }) {
  const t = useListingText(),
    client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  const api = listingDesk(branch);
  const scope = getAuthScope(),
    desk = branch ? currentBranch()?.id : undefined;
  const query = useQuery({
    queryKey: branch
      ? ['agent', 'private-products', desk, 'listings']
      : ['admin', 'overview', scope, 'listings'],
    queryFn: api.read,
    enabled: open,
    retry: false,
  });
  async function run(action: () => Promise<unknown>) {
    if (sending.current || scope !== getAuthScope() || (branch && desk !== currentBranch()?.id)) return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await action();
      toast.auto(t.saved);
      await client.invalidateQueries({
        queryKey: branch ? ['agent', 'private-products', desk] : ['admin', 'overview'],
      });
    } catch {
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <details data-listing-desk className="p-5 text-xs" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">{t.title}</summary>
      {open && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={btn}
              disabled={busy || query.isFetching}
              onClick={() => {
                setFailed(false);
                void query.refetch();
              }}
            >
              {t.refresh}
            </button>
            {(failed || query.isError) && (
              <span role="alert" style={{ color: 'var(--danger)' }}>
                {t.error}
              </span>
            )}
          </div>
          <fieldset
            disabled={busy || query.isFetching}
            className="space-y-4 min-w-0"
            aria-busy={busy || query.isFetching}
          >
            {query.data?.policies.map((p) => (
              <form
                key={p.branch + p.version}
                className="flex flex-wrap gap-2 items-center"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const choice = new FormData(e.currentTarget).get('mode');
                  const mode = modes.find((m) => m === choice);
                  if (!mode || mode === p.mode) return;
                  if (
                    mode === 'blocked' &&
                    !(await openConfirm({ title: t.blocked, description: p.slug, tone: 'danger' }))
                  )
                    return;
                  await run(() => api.save({ branch: p.branch, version: p.version, mode }));
                }}
              >
                <label className="flex flex-wrap gap-2 items-center min-w-0 break-all">
                  @{p.slug}
                  <select name="mode" className="acct-input min-w-0 max-w-full" defaultValue={p.mode}>
                    {modes.map((m) => (
                      <option key={m} value={m}>
                        {t[m]}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" className={btn}>
                  {t.save}
                </button>
              </form>
            ))}
            {query.data?.pending.map((r) => (
              <form
                key={r.branch + r.sku + r.version}
                className="space-y-2 border border-[var(--border-color)] rounded-xl p-4 break-words"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const approve =
                    (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'approve';
                  const note = String(new FormData(form).get('note') ?? '').trim();
                  if (!approve && !note) {
                    toast.error(t.reason);
                    return;
                  }
                  void run(() =>
                    api.save({ branch: r.branch, sku: r.sku, version: r.version, approve, note })
                  );
                }}
              >
                <p className="font-semibold">
                  {t.pending} · @{r.slug} · {r.title} · ¥{(Number(r.price) / 100).toFixed(2)}
                </p>
                <p>
                  {[r.category, r.family, r.variant, t[r.kind], r.instant ? t.instant : t.manual]
                    .filter(Boolean)
                    .join(' · ')}{' '}
                  · {t.warranty} {r.warranty} · {t.days} {r.days}
                </p>
                {r.cover && (
                  <img alt={r.title} src={r.cover} className="h-14 w-14 rounded-2xl object-cover" />
                )}
                <p className="whitespace-pre-wrap">{r.description}</p>
                <div className="flex flex-wrap gap-2">
                  <input
                    name="note"
                    maxLength={300}
                    className="acct-input flex-1 min-w-36"
                    aria-label={t.reason}
                    placeholder={t.reason}
                  />
                  <button type="submit" className={btn} value="reject">
                    {t.reject}
                  </button>
                  <button type="submit" className={primary} value="approve">
                    {t.approve}
                  </button>
                </div>
              </form>
            ))}
            {query.data && query.data.items.length === 0 && <p>{t.empty}</p>}
            {query.data && query.data.items.length > 0 && (
              <p style={{ color: 'var(--ink-muted)' }}>{t.hint}</p>
            )}
            <div className="max-h-80 overflow-y-auto space-y-2">
              {query.data?.items.map((i) => (
                <details key={i.sku} className="bg-[var(--bg-subtle)] rounded-xl p-3 break-words">
                  <summary className="cursor-pointer">
                    {i.title} ·{' '}
                    {i.archived
                      ? t.archived
                      : i.published
                        ? t.published
                        : i.state === 'blocked'
                          ? t.paused
                          : i.state === 'approved'
                            ? t.draft
                            : t[i.state]}{' '}
                    {i.note}
                  </summary>
                  {checked === i.sku ? (
                    <Readiness branch={branch} sku={i.sku} version={i.version} />
                  ) : (
                    <button type="button" className={`${btn} mt-3`} onClick={() => setChecked(i.sku)}>
                      {t.diagnose}
                    </button>
                  )}
                  <form
                    className="flex flex-wrap items-center gap-2 mt-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const form = e.currentTarget;
                      const title = String(new FormData(form).get('title')).trim();
                      if (!title) return;
                      void run(async () => {
                        await api.copy(i.sku, i.version, title);
                        form.reset();
                      });
                    }}
                  >
                    <input
                      className="acct-input min-w-36 flex-1"
                      name="title"
                      required
                      maxLength={160}
                      aria-label={t.name}
                      placeholder={t.name}
                    />
                    <button type="submit" className={btn}>
                      {t.copy}
                    </button>
                  </form>
                </details>
              ))}
            </div>
          </fieldset>
        </div>
      )}
    </details>
  );
}
