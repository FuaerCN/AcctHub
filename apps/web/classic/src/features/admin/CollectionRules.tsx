import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { type CollectionPolicy, collectionApi } from '../../api/collection';
import { getAuthScope } from '../../api/http';
import { invalidateOuterStorefrontQueries } from '../../app/query-client';
import { openConfirm } from '../../components/ConfirmDialog';
import { useI18n } from '../../i18n';
import { collectionText } from '../../i18n/collection';

const input = 'acct-input w-full mt-1 text-xs';
const muted = { color: 'var(--ink-muted)' };
export function CollectionRules() {
  const [open, setOpen] = useState(false);
  const { locale } = useI18n();
  return (
    <details
      className="paper-card rounded-2xl p-5 sm:p-6"
      data-collection-rules
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="font-editorial text-lg font-semibold cursor-pointer">
        {collectionText[locale].title}
      </summary>
      {open && <Policy />}
    </details>
  );
}
function Policy() {
  const { locale } = useI18n(),
    t = collectionText[locale],
    scope = getAuthScope();
  const [shop, setShop] = useState(''),
    [sku, setSku] = useState('');
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState<'done' | 'error'>();
  const mounted = useRef(true),
    running = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const same = () => mounted.current && scope === getAuthScope();
  const query = useQuery({
    queryKey: ['admin', 'collection', scope],
    queryFn: ({ signal }) => collectionApi.read(signal),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const selected =
    data?.shops.find((s) => s.branch === shop) ||
    (!shop && data?.shops.length === 1 ? data.shops[0] : undefined);
  const items = data?.items.filter((row) => row.branch === selected?.branch) ?? [];
  const item = items.find((row) => row.sku === sku);
  const rules = data?.rules.filter((r) => r.branch === selected?.branch);
  const base = rules?.find((r) => !r.sku);
  const override = rules?.find((r) => r.sku === (sku || null));
  const inherited = !!sku && (!override || override.inherit);
  const current = inherited ? base?.merchant : override?.merchant;
  const mode = inherited ? 'inherit' : override?.standby ? 'standby' : current ? 'platform' : 'own';
  const [change, setChange] = useState('');
  const next = change || mode,
    blocked = busy || query.isFetching;
  const reset = () => {
    setChange('');
    setMessage(undefined);
  };
  async function save() {
    if (
      blocked ||
      running.current ||
      !same() ||
      !selected ||
      next === mode ||
      query.isError ||
      (sku && !item) ||
      ((next === 'standby' || next === 'platform') && !selected.merchant)
    )
      return;
    running.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const label =
        next === 'standby'
          ? t.standby
          : next === 'platform'
            ? `${t.platform} · ${selected.merchant}`
            : next === 'inherit'
              ? `${t.inherit} · ${base?.merchant || t.independent}`
              : t.independent;
      const confirmed = await openConfirm({
        title: t.save,
        description: `@${selected.slug} · ${item ? `${item.title} · ${item.sku}` : t.fallback}`,
        detail: label,
        confirmLabel: t.save,
        tone: 'accent',
      });
      if (!confirmed || !same()) return;
      const rule: CollectionPolicy['rules'][number] = {
        branch: selected.branch,
        sku: sku || null,
        standby: next === 'standby',
        merchant: next === 'platform' || next === 'standby' ? selected.merchant : null,
        inherit: next === 'inherit',
        revision: override?.revision ?? 0,
      };
      await collectionApi.save(rule);
      if (!same()) return;
      const result = await query.refetch();
      const saved = result.data?.rules.find((r) => r.branch === rule.branch && r.sku === rule.sku);
      if (
        !result.isSuccess ||
        !saved ||
        saved.standby !== rule.standby ||
        saved.inherit !== rule.inherit ||
        saved.merchant !== rule.merchant
      )
        throw new Error('STALE');
      if (same()) {
        setChange('');
        setMessage('done');
        void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: true });
      }
    } catch {
      if (same()) setMessage('error');
    } finally {
      running.current = false;
      if (same()) setBusy(false);
    }
  }
  return (
    <section className="space-y-4 mt-4 text-xs" aria-busy={blocked}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p style={muted}>{t.hint}</p>
        <button
          type="button"
          className="acct-btn-secondary"
          disabled={blocked}
          onClick={() => {
            reset();
            void query.refetch();
          }}
        >
          {blocked ? t.busy : t.refresh}
        </button>
      </header>
      {query.isError || message === 'error' ? (
        <p role="alert" className="text-[var(--danger)]">
          {t.error}
        </p>
      ) : (
        message && (
          <p role="status" className="text-[var(--success)]">
            {t[message]}
          </p>
        )
      )}
      {data &&
        !query.isError &&
        (data.shops.length ? (
          <fieldset className="space-y-3 min-w-0" disabled={blocked}>
            <div className="grid gap-3 md:grid-cols-3">
              <label className="min-w-0">
                {t.shop}
                <select
                  value={selected?.branch ?? ''}
                  className={input}
                  name="branch"
                  onChange={(e) => {
                    setShop(e.target.value);
                    setSku('');
                    reset();
                  }}
                >
                  <option value="" disabled>
                    —
                  </option>
                  {data.shops.map((s) => (
                    <option key={s.branch} value={s.branch}>
                      @{s.slug}
                    </option>
                  ))}
                </select>
              </label>
              {selected && (
                <>
                  <label className="min-w-0">
                    {t.scope}
                    <select
                      value={sku}
                      className={input}
                      name="sku"
                      onChange={(e) => {
                        setSku(e.target.value);
                        reset();
                      }}
                    >
                      <option value="">{t.fallback}</option>
                      {items.map((p) => (
                        <option value={p.sku} key={p.sku}>
                          {p.title} · {p.sku.slice(0, 8)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="min-w-0">
                    {t.payee}
                    <select
                      value={next}
                      className={input}
                      name="mode"
                      onChange={(e) => {
                        setChange(e.target.value);
                        setMessage(undefined);
                      }}
                    >
                      {sku && <option value="inherit">{t.inherit}</option>}
                      {selected.merchant && <option value="standby">{t.standby}</option>}
                      <option value="own">{t.independent}</option>
                      {(selected.merchant || current) && (
                        <option disabled={!selected.merchant} value="platform">
                          {t.platform} · {selected.merchant || current}
                        </option>
                      )}
                    </select>
                  </label>
                </>
              )}
            </div>
            {selected && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 break-all">
                  <p>
                    {t.current} ·{' '}
                    {(inherited ? base : override)?.standby
                      ? t.standby
                      : current
                        ? `${t.platform} · ${current}`
                        : t.independent}
                  </p>
                  {!selected.merchant && (
                    <p className="mt-1" style={muted}>
                      {t.none}
                    </p>
                  )}
                </div>
                <button
                  className="acct-btn-primary"
                  type="button"
                  disabled={next === mode || message === 'error' || (!!sku && !item)}
                  onClick={() => void save()}
                >
                  {t.save}
                </button>
              </div>
            )}
          </fieldset>
        ) : (
          <p style={muted}>{t.empty}</p>
        ))}
    </section>
  );
}
