import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { currentBranch } from '../api/branch';
import { getAuthScope } from '../api/http';
import {
  type Contract,
  type Invitation,
  type Market,
  type PriceDecision,
  partnerships,
  type SyncField,
  type TransferCommand,
} from '../api/partnerships';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { useI18n } from '../i18n';
import { useListingText } from '../i18n/listings';
import { useMarketText } from '../i18n/market';
import { decimal, minorUnits, type PricingMethod, shelfPrice } from '../lib/market-pricing';
import { openConfirm } from './ConfirmDialog';
import { StoreEconomy } from './StoreEconomy';

const dim = { color: 'var(--ink-muted)' };
const input = 'acct-input mt-1 w-full min-w-0 text-xs';
const buttons = 'flex flex-wrap items-center gap-2';
const methods = ['markup', 'margin', 'fixed'] as const;
const views = ['incoming', 'outgoing', 'propose'] as const;
type View = (typeof views)[number];
type Item = { row: Contract; title: string; price: string; extraDays: number };
type Action =
  | { adjust: Contract; cmd: PriceDecision; summary: string }
  | { sync: Contract; follow?: boolean; field: SyncField; summary: string }
  | { transfer: TransferCommand; summary: string }
  | { order: Market['orders'][number]; cents: string; refund: 'request' | 'approve' | 'reject' }
  | { invite: Invitation; preview: string }
  | { end: Contract }
  | { items: Item[] };

export function SupplyMarket({ branch = false }: { branch?: boolean }) {
  const t = useMarketText();

  const [open, setOpen] = useState(false);
  return (
    <details
      className="p-5 text-xs border-b border-[var(--border-color)]"
      onToggle={(e) => setOpen(e.currentTarget.open)}
      data-supply-market
    >
      <summary className="cursor-pointer font-semibold">{t.market}</summary>
      {open && <MarketPanel branch={branch} />}
    </details>
  );
}

function MarketPanel({ branch }: { branch: boolean }) {
  const t = useMarketText(),
    client = useQueryClient();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<View>('incoming');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState('');
  const running = useRef(false),
    mounted = useRef(true);
  const scope = getAuthScope(),
    desk = branch ? currentBranch()?.id : undefined;
  const same = () => mounted.current && scope === getAuthScope() && (!branch || desk === currentBranch()?.id);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const api = partnerships(branch);
  const { data, refetch, isError, isFetching } = useQuery({
    queryKey: ['partnerships', scope, desk],
    queryFn: ({ signal }) => api.read(signal),
    retry: false,
    refetchOnWindowFocus: false,
  });
  async function submit(action: Action) {
    if (running.current || !same()) return;
    running.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    let changed = 0;
    try {
      const title =
        'adjust' in action
          ? action.cmd.action === 'quote'
            ? t.adjust
            : action.cmd.action === 'approve'
              ? t.confirmPrice
              : t.cancelPrice
          : 'sync' in action
            ? action.follow === undefined
              ? t.sync
              : action.follow
                ? t.follow
                : t.detach
            : 'transfer' in action
              ? t[action.transfer.action]
              : 'order' in action
                ? t[action.refund]
                : 'invite' in action
                  ? t.propose
                  : 'end' in action
                    ? t.end
                    : t.accept;
      const description =
        'adjust' in action
          ? action.summary
          : 'sync' in action
            ? action.summary
            : 'transfer' in action
              ? action.summary
              : 'order' in action
                ? `@${action.order.partner} · ${action.order.title} · ¥${decimal(action.cents)} · ${action.order.id}`
                : 'invite' in action
                  ? action.preview
                  : 'end' in action
                    ? `${action.end.supplier} → ${action.end.retailer} · ${action.end.title} · v${action.end.version}`
                    : action.items.length === 1
                      ? `${action.items[0].row.supplier} · ${action.items[0].title} · ¥${decimal(action.items[0].row.cents)} → ¥${decimal(action.items[0].price)}`
                      : `${t.accept} × ${action.items.length}`;
      const detail =
        'adjust' in action
          ? t.priceTerms
          : 'sync' in action
            ? action.follow === undefined
              ? t.syncHint
              : t.followHint
            : 'transfer' in action
              ? t.settleHint
              : 'order' in action
                ? t.returnHint
                : 'invite' in action
                  ? action.invite.terms
                  : 'end' in action
                    ? t.endHint
                    : t.acceptHint;
      if (
        !(await openConfirm({
          title,
          description,
          detail,
          confirmLabel: title,
          tone: 'order' in action || 'end' in action ? 'danger' : 'accent',
        })) ||
        !same()
      )
        return;
      if ('adjust' in action) {
        await api.price(action.adjust, action.cmd);
        changed++;
      } else if ('sync' in action) {
        await api.sync(action.sync, action.field, action.follow);
        changed++;
      } else if ('transfer' in action) {
        await api.settle(action.transfer);
        changed++;
      } else if ('order' in action) {
        await api.refund(
          action.order.id,
          action.refund,
          action.order.revision + (action.refund === 'request' ? 1 : 0),
          action.cents
        );
        changed++;
      } else if ('invite' in action) {
        await api.invite(action.invite);
        changed++;
        if (same()) setTab('outgoing');
      } else if ('end' in action) {
        await api.end(action.end);
        changed++;
      } else {
        for (const item of action.items) {
          if (!same()) return;
          await api.accept(item.row, item.title, item.price, item.extraDays);
          changed++;
        }
      }
    } catch {
      if (same()) setError(t.failed);
    } finally {
      if (changed && same()) {
        setMessage(`${t.done} · ${changed}`);
        await refetch();
        if (same() && branch) {
          await client.invalidateQueries({ queryKey: ['agent', 'pricing', desk] });
          await client.invalidateQueries({ queryKey: ['agent', 'private-products', desk] });
        } else if (same()) {
          await client.invalidateQueries({ queryKey: ['admin', 'overview'] });
          await invalidateOuterStorefrontQueries({ catalog: true, bootstrap: true });
        }
      }
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={buttons}>
          {views.map((view) => (
            <button
              key={view}
              data-market-view={view}
              type="button"
              disabled={busy}
              aria-pressed={tab === view}
              onClick={() => {
                setTab(view);
                setError('');
                setMessage('');
              }}
              className="rounded-full px-3 py-2 font-semibold cursor-pointer"
              style={{
                background: tab === view ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                color: tab === view ? 'var(--accent)' : 'var(--ink-secondary)',
              }}
            >
              {t[view]}
            </button>
          ))}
        </div>
        <button
          className="acct-btn-secondary"
          type="button"
          disabled={busy || isFetching}
          onClick={() => {
            setError('');
            setMessage('');
            void refetch();
          }}
        >
          {t.refresh}
        </button>
      </div>
      {(error || isError) && (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {error || t.failed}
        </p>
      )}
      {(isFetching || message) && <p role="status">{isFetching ? t.loading : message}</p>}
      {data && (
        <fieldset disabled={busy || isFetching || isError} className="space-y-4 min-w-0">
          <p className="break-all font-semibold">
            @{data.shop} · {t.funds} <span className="font-mono-num">¥{decimal(data.balance)}</span>
          </p>
          <p style={dim}>{t.fundHint}</p>
          <StoreEconomy branch={branch} />
          <Transfers data={data} submit={submit} />
          {data.orders.length > 0 && (
            <details className="rounded-xl border border-[var(--border-color)] p-4 space-y-3">
              <summary className="font-semibold cursor-pointer">
                {t.returns} · {data.orders.length}
              </summary>
              <p style={dim}>{t.returnHint}</p>
              {data.orders.map((order) => {
                const key = `${order.id}:${order.revision}`;
                const value = amounts[key] ?? decimal(order.remaining);
                const cents = order.requested ? order.amount : minorUnits(value);
                return (
                  <div
                    key={order.id}
                    className="flex flex-wrap gap-3 justify-between items-center border-t border-[var(--border-color)] pt-3"
                  >
                    <div className="min-w-0 break-all">
                      <strong>
                        {order.incoming ? t.incoming : t.outgoing} · @{order.partner} · {order.title} · ¥
                        {decimal(order.cents)}
                      </strong>
                      <p className="mt-1" style={dim}>
                        v{order.version} · {order.id}
                      </p>
                    </div>
                    {order.remaining === '0' ? (
                      <span>{order.returned ? t.returned : t.declined}</span>
                    ) : (
                      <div className={buttons}>
                        {order.returned === false && <span>{t.declined}</span>}
                        <span>
                          {t.refundable} ¥{decimal(order.remaining)}
                        </span>
                        {order.requested && order.amount && (
                          <span>
                            {order.overdue ? t.overdue : t.awaiting} ¥{decimal(order.amount)}
                          </span>
                        )}
                        {!order.requested && order.eligible && order.incoming && (
                          <label className="min-w-0">
                            {t.request} (¥)
                            <input
                              className={input}
                              value={value}
                              onChange={(e) => setAmounts({ ...amounts, [key]: e.target.value })}
                              inputMode="decimal"
                            />
                          </label>
                        )}
                        {!order.requested && !order.eligible && <span>{t.returnClosed}</span>}
                        {(order.requested && !order.incoming
                          ? (['approve', 'reject'] as const)
                          : !order.requested && order.eligible && order.incoming
                            ? (['request'] as const)
                            : []
                        ).map((refund) => (
                          <button
                            key={refund}
                            className="acct-btn-secondary"
                            type="button"
                            disabled={!cents || BigInt(cents) > BigInt(order.remaining)}
                            onClick={() => void submit({ order, refund, cents: String(cents) })}
                          >
                            {t[refund]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </details>
          )}
          {tab === 'propose' ? (
            <OfferForm data={data} submit={submit} />
          ) : (
            <>
              <p style={dim}>{branch ? t.how : t.adminHow}</p>
              <Offers key={tab} data={data} incoming={tab === 'incoming'} submit={submit} />
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}
type Props = { data: Market; submit: (a: Action) => Promise<void> };
function PricePanel({ row, submit }: Pick<Props, 'submit'> & { row: Contract }) {
  const t = useMarketText(),
    { locale } = useI18n();
  const [invalid, setInvalid] = useState(false);
  const change = row.adjustment;
  const preview = (cents: string, starts: string | null) =>
    `@${row.retailer} · ${row.title} · ¥${decimal(row.cents)} → ¥${decimal(cents)} · ${starts ? new Date(starts).toLocaleString(locale) : t.approveNow}`;
  if (change) {
    const summary = preview(change.cents, change.starts);
    const spread = change.spread === null ? null : BigInt(change.spread);
    return (
      <section className="rounded-xl p-3 space-y-2" style={{ background: 'var(--bg-subtle)' }}>
        <p>
          {change.state === 'pending' ? t.awaitPrice : t.scheduledPrice} · {summary}
        </p>
        {spread !== null && (
          <p style={{ color: spread < 0n ? 'var(--danger)' : 'var(--ink-secondary)' }}>
            {t.afterFee} · {spread < 0n ? '−' : ''}¥{decimal(spread < 0n ? -spread : spread)}{' '}
            {spread < 0n && t.stopSale}
          </p>
        )}
        <p style={dim}>{t.priceTerms}</p>
        {change.state === 'pending' && (
          <div className={buttons}>
            <button
              type="button"
              className="acct-btn-secondary"
              onClick={() => void submit({ adjust: row, cmd: { action: 'cancel', id: change.id }, summary })}
            >
              {t.cancelPrice}
            </button>
            {row.incoming && (
              <button
                type="button"
                className="acct-btn-primary"
                onClick={() =>
                  void submit({ adjust: row, cmd: { action: 'approve', id: change.id }, summary })
                }
              >
                {t.confirmPrice}
              </button>
            )}
          </div>
        )}
      </section>
    );
  }
  return (
    <details>
      <summary className="cursor-pointer font-semibold">{t.adjust}</summary>
      <form
        className="mt-3 grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget),
            cents = minorUnits(String(data.get('cents'))),
            when = String(data.get('when'));
          const time = when ? Date.parse(when) : null;
          if (
            !cents ||
            String(cents) === row.cents ||
            (time !== null &&
              (!Number.isFinite(time) || time <= Date.now() || time >= Date.parse(row.expires)))
          ) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          const starts = time === null ? null : new Date(time).toISOString();
          void submit({
            adjust: row,
            cmd: { action: 'quote', prior: row.cents, cents: String(cents), starts },
            summary: preview(String(cents), starts),
          });
        }}
      >
        <label className="min-w-0">
          {t.price} (¥)
          <input type="number" min="0.01" step="0.01" required name="cents" className={input} />
        </label>
        <label className="min-w-0">
          {t.starts}
          <input type="datetime-local" name="when" className={input} />
        </label>
        <p className="sm:col-span-2" style={dim}>
          {t.priceTerms} {t.approveNow}
        </p>
        {invalid && (
          <p role="alert" style={{ color: 'var(--danger)' }}>
            {t.invalid}
          </p>
        )}
        <button type="submit" className="acct-btn-primary justify-self-start">
          {t.adjust}
        </button>
      </form>
    </details>
  );
}

function OfferForm({ data, submit }: Props) {
  const t = useMarketText();
  const { locale } = useI18n();
  const [sku, setSku] = useState('');
  const [error, setError] = useState(false);
  const upstream = new Map(data.contracts.filter((r) => r.incoming && r.sku).map((r) => [r.sku, r] as const));
  const offers = data.products.map((product) => {
    const parent = upstream.get(product.sku);
    const allowed = !parent || (parent.state === 'active' && !expired(parent) && parent.depth > 0);
    return {
      ...product,
      allowed,
      parent,
      available: parent ? Math.min(product.available, room(parent)) : product.available,
    };
  });
  const source = offers.find((x) => x.sku === sku);
  const depthLimit = source?.parent ? Math.max(0, source.parent.depth - 1) : 8;
  if (!data.products.length) return <p>{t.noSource}</p>;
  return (
    <form
      className="grid min-w-0 gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        const fields = new FormData(e.currentTarget);
        const value = (name: string) => String(fields.get(name) ?? '').trim();
        const retailer = value('retailer').toLowerCase(),
          price = minorUnits(value('cents'));
        const units = Number(value('units')),
          depth = Number(value('depth')),
          expires = new Date(value('expires'));
        if (
          !source?.allowed ||
          depth > depthLimit ||
          (source.parent && expires.getTime() > Date.parse(source.parent.expires)) ||
          retailer === data.shop ||
          !price ||
          price < BigInt(source.cost) ||
          units > source.available ||
          !(expires.getTime() > Date.now())
        ) {
          setError(true);
          return;
        }
        setError(false);
        const invite = {
          retailer,
          source: source.sku,
          cents: String(price),
          units,
          depth,
          expires: expires.toISOString(),
          responseHours: Number(value('responseHours')),
          refundDays: Number(value('refundDays')),
          settlementDays: Number(value('settlementDays')),
          terms: value('terms'),
        };
        const preview = `${source.title} → @${retailer} · ¥${decimal(price)} × ${units} · ${t.depth} ${depth} · ${t.until} ${value('expires').replace('T', ' ')}`;
        void submit({ invite, preview });
      }}
    >
      <p style={dim} className="sm:col-span-2">
        {t.proposeHint}
      </p>
      <label className="min-w-0">
        {t.shop}
        <input
          className={input}
          name="retailer"
          maxLength={48}
          pattern="[a-z0-9][a-z0-9\-]{0,47}"
          required
          autoCapitalize="off"
        />
      </label>
      <label className="min-w-0">
        {t.source}
        <select
          className={input}
          required
          value={sku}
          name="source"
          onChange={(e) => {
            setSku(e.target.value);
            setError(false);
          }}
        >
          <option value="">—</option>
          {offers.map((p) => (
            <option key={p.sku} value={p.sku} disabled={!p.available || !p.allowed}>
              {p.category} · {p.title} · {p.sku.slice(0, 8)} ·{' '}
              {p.allowed ? `${t.stock} ${p.available}` : t.blocked}
            </option>
          ))}
        </select>
      </label>
      {source && (
        <p className="sm:col-span-2">
          {t.cost} ¥{decimal(source.cost)} · {t.retail} ¥{decimal(source.price)} · {t.warranty}{' '}
          {source.warranty}
          {source.parent && (
            <>
              {' '}
              · {t.remaining} {depthLimit} · {t.until}{' '}
              {new Date(source.parent.expires).toLocaleString(locale)}
            </>
          )}
        </p>
      )}
      <label className="min-w-0">
        {t.price} (¥)
        <input
          className={input}
          key={sku}
          type="number"
          step="0.01"
          min={source && BigInt(source.cost) > 0n ? decimal(source.cost) : '0.01'}
          max="9999999999.99"
          name="cents"
          required
        />
      </label>
      <label className="min-w-0">
        {t.units}
        <input
          className={input}
          type="number"
          min={1}
          max={Math.min(10000, source?.available ?? 10000)}
          defaultValue={1}
          name="units"
          required
        />
      </label>
      <label className="min-w-0">
        {t.depth}
        <input
          className={input}
          type="number"
          min={0}
          key={sku}
          max={depthLimit}
          defaultValue={0}
          name="depth"
          required
        />
      </label>
      <label className="min-w-0">
        {t.until}
        <input className={input} type="datetime-local" name="expires" required />
      </label>
      {(
        [
          ['responseHours', 1, 720, 24],
          ['refundDays', 1, 3650, 30],
          ['settlementDays', 0, 365, 0],
        ] as const
      ).map(([name, min, max, initial]) => (
        <label key={name} className="min-w-0">
          {t[name]}
          <input
            type="number"
            className={input}
            required
            name={name}
            min={min}
            max={max}
            defaultValue={initial}
          />
        </label>
      ))}
      <label className="sm:col-span-2">
        {t.terms}
        <textarea className={input} name="terms" maxLength={500} rows={3} placeholder={t.defaultTerms} />
      </label>
      {error && (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {t.invalid}
        </p>
      )}
      <button
        className="acct-btn-primary justify-self-start"
        disabled={!source?.allowed || source.available < 1}
        type="submit"
      >
        {t.propose}
      </button>
    </form>
  );
}

type Draft = { extraDays?: string; title: string; value: string; selected: boolean };
const keyOf = (r: Contract) => `${r.id}:${r.version}`;
const room = (r: Contract) => Math.max(0, Math.min(r.stock, r.units - r.used));
const expired = (r: Contract) => Date.parse(r.expires) <= Date.now();
const eligible = (r: Contract) => r.incoming && r.state === 'pending' && !expired(r) && room(r) >= r.units;
function Offers({ data, incoming, submit }: Props & { incoming: boolean }) {
  const listing = useListingText();
  const t = useMarketText(),
    { locale } = useI18n();
  const [category, setCategory] = useState(''),
    [search, setSearch] = useState('');
  const [method, setMethod] = useState<PricingMethod>('markup');
  const [value, setValue] = useState(''),
    [invalid, setInvalid] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const rows = data.contracts.filter((r) => r.incoming === incoming);
  const categories = [...new Set(rows.map((r) => r.category).filter(Boolean))];
  const visible = rows.filter(
    (r) =>
      (!category || category === r.category) &&
      [r.title, r.supplier, r.retailer, r.source]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase())
  );
  const available = visible.filter(eligible);
  const draft = (r: Contract) =>
    drafts[keyOf(r)] ?? { title: r.title.slice(0, 120), value: '', selected: false };
  function update(items: Contract[], patch: (r: Contract) => Partial<Draft>) {
    setDrafts((prev) => {
      const next = { ...prev };
      for (const row of items) next[keyOf(row)] = { ...(prev[keyOf(row)] ?? draft(row)), ...patch(row) };
      return next;
    });
    setInvalid(false);
  }
  const selected = available.filter((r) => draft(r).selected);
  function accept(items: Contract[]) {
    const offers: Item[] = [];
    for (const row of items) {
      const { title, value, extraDays = '0' } = draft(row);
      const price = shelfPrice(row.cents, 'fixed', value);
      if (
        !/^\d+$/.test(extraDays) ||
        Number(extraDays) + row.warranty > 3650 ||
        !eligible(row) ||
        !title.trim() ||
        title.trim().length > 120 ||
        !price
      ) {
        setInvalid(true);
        return;
      }
      offers.push({ extraDays: Number(extraDays), row, title: title.trim(), price: String(price) });
    }
    if (offers.length) void submit({ items: offers });
  }
  if (!rows.length) return <p>{t.empty}</p>;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="min-w-0">
          {t.search}
          <input type="search" className={input} value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <label className="min-w-0">
          {t.all}
          <select value={category} className={input} onChange={(e) => setCategory(e.target.value)}>
            <option value="">{t.all}</option>
            {categories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      </div>
      {available.length > 0 && (
        <div className="space-y-3 rounded-xl p-3 bg-[var(--bg-subtle)]">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={selected.length === available.length}
              onChange={(e) => {
                const checked = e.target.checked;
                update(available, () => ({ selected: checked }));
              }}
            />
            {t.choose} · {selected.length} / {available.length}
          </label>
          <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="min-w-0">
              {t.method}
              <select
                className={input}
                value={method}
                onChange={(e) => {
                  const next = methods.find((m) => m === e.target.value);
                  if (next) setMethod(next);
                  setValue('');
                }}
              >
                {methods.map((m) => (
                  <option value={m} key={m}>
                    {t[m]}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0">
              {t[method]}
              <input
                type="number"
                min={0}
                step="0.01"
                className={input}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={!selected.length || !value}
              className="acct-btn-secondary"
              onClick={() => {
                if (selected.some((r) => !shelfPrice(r.cents, method, value))) {
                  setInvalid(true);
                  return;
                }
                update(selected, (r) => ({ value: decimal(shelfPrice(r.cents, method, value) ?? 0n) }));
              }}
            >
              {t.apply}
            </button>
            <button
              type="button"
              className="acct-btn-primary"
              disabled={!selected.length}
              onClick={() => accept(selected)}
            >
              {t.accept} · {selected.length}
            </button>
          </div>
        </div>
      )}
      {invalid && (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {t.invalid}
        </p>
      )}
      {!visible.length && <p>{t.empty}</p>}
      {visible.map((r) => {
        const { title, value, selected } = draft(r),
          price = shelfPrice(r.cents, 'fixed', value);
        const state = r.state === 'ended' ? 'ended' : expired(r) ? 'expired' : r.state;
        return (
          <article
            key={keyOf(r)}
            data-contract={r.id}
            className="rounded-xl border p-4 space-y-3 min-w-0 break-words"
            style={{ borderColor: selected ? 'var(--accent)' : 'var(--border-color)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 min-w-0 font-semibold">
                {eligible(r) && (
                  <input
                    type="checkbox"
                    aria-label={`${r.title} · ${r.supplier} · v${r.version}`}
                    checked={selected}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      update([r], () => ({ selected: checked }));
                    }}
                  />
                )}
                <span className="min-w-0 break-all">
                  {r.title} · @{incoming ? r.supplier : r.retailer} · v{r.version}
                </span>
              </div>
              <span
                className="rounded-full font-semibold px-3 py-1"
                style={{
                  background: 'var(--bg-subtle)',
                  color: state === 'active' ? 'var(--success)' : 'var(--ink-secondary)',
                }}
              >
                {t[state]}
              </span>
            </div>
            <p className="leading-relaxed">
              {t.price} <strong className="font-mono-num">¥{decimal(r.cents)}</strong> · {t.stock} {room(r)} ·{' '}
              {t.used} {r.used} / {r.units} · {t.warranty} {r.warranty} · {t.depth} {r.depth}
              <br />
              {t.responseHours} {r.responseHours} · {t.refundDays} {r.refundDays} · {t.settlementDays}{' '}
              {r.settlementDays} · {t.extraDays} {r.extraDays}
            </p>
            <p style={dim}>
              {t.until} {new Date(r.expires).toLocaleString(locale)}
            </p>
            {state === 'active' && (!r.incoming || r.adjustment) && <PricePanel row={r} submit={submit} />}
            {r.incoming && state === 'pending' && room(r) < r.units && (
              <p style={{ color: 'var(--danger)' }}>{t.insufficient}</p>
            )}
            {r.incoming && state === 'active' && (
              <p style={dim}>
                {r.listingState === 'published'
                  ? listing.published
                  : r.listingState === 'blocked'
                    ? listing.paused
                    : r.listingState === 'approved'
                      ? listing.draft
                      : r.listingState
                        ? listing[r.listingState]
                        : t.reviewHint}
              </p>
            )}
            {state === 'active' &&
              r.preview &&
              (['title', 'category', 'description', 'cover', 'priority'] as const).map((field) => {
                const preview = r.preview;
                if (!preview) return null;
                const follows = preview.follows.includes(field);
                const before = String(preview.local[field]) || '—',
                  after = String(preview.source[field]) || '—';
                return (
                  <details key={field} className="min-w-0 rounded-xl border border-[var(--border-color)] p-3">
                    <summary className="cursor-pointer font-semibold">
                      {follows ? t.follow : t.sync} · {t[field]}
                    </summary>
                    <div className="mt-3 grid gap-3 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] sm:grid-cols-2">
                      <p style={dim}>
                        @{r.retailer}
                        <br />
                        {field === 'cover' && before !== '—' ? (
                          <img src={before} alt={t.cover} className="h-14 w-14 rounded-2xl object-cover" />
                        ) : (
                          before
                        )}
                      </p>
                      <p>
                        @{r.supplier}
                        <br />
                        {field === 'cover' && after !== '—' ? (
                          <img src={after} alt={t.cover} className="h-14 w-14 rounded-2xl object-cover" />
                        ) : (
                          after
                        )}
                      </p>
                    </div>
                    {!follows && before !== after && (
                      <button
                        className="acct-btn-secondary mt-3"
                        type="button"
                        onClick={() =>
                          void submit({
                            sync: r,
                            field,
                            summary: `${r.title} · ${t[field]} · @${r.supplier} → @${r.retailer}`,
                          })
                        }
                      >
                        {t.sync}
                      </button>
                    )}{' '}
                    <button
                      type="button"
                      className="acct-btn-secondary mt-3"
                      onClick={() =>
                        void submit({
                          sync: r,
                          field,
                          follow: !follows,
                          summary: `${r.title} · ${t[field]} · @${r.supplier} → @${r.retailer}`,
                        })
                      }
                    >
                      {follows ? t.detach : t.follow}
                    </button>
                  </details>
                );
              })}
            {r.terms && (
              <p className="whitespace-pre-wrap">
                {t.terms} · {r.terms}
              </p>
            )}
            {eligible(r) && (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="min-w-0">
                  {t.title}
                  <input
                    className={input}
                    maxLength={120}
                    value={title}
                    onChange={(e) => {
                      const title = e.target.value;
                      update([r], () => ({ title }));
                    }}
                  />
                </label>
                <label className="min-w-0">
                  {t.extraDays}
                  <input
                    type="number"
                    className={input}
                    min={0}
                    max={3650 - r.warranty}
                    value={draft(r).extraDays ?? '0'}
                    onChange={(e) => {
                      const extraDays = e.target.value;
                      update([r], () => ({ extraDays }));
                    }}
                  />
                </label>
                <label className="min-w-0">
                  {t.retail} (¥)
                  <input
                    type="number"
                    name="price"
                    step="0.01"
                    min={decimal(r.cents)}
                    className={input}
                    value={value}
                    aria-invalid={!!value && !price}
                    onChange={(e) => {
                      const value = e.target.value;
                      update([r], () => ({ value }));
                    }}
                  />
                </label>
                <p
                  className="sm:col-span-2"
                  style={{ color: value && !price ? 'var(--danger)' : 'var(--ink-secondary)' }}
                >
                  {value && !price
                    ? t.invalid
                    : `${t.spread} · ${price ? `¥${decimal(price - BigInt(r.cents))}` : '—'}`}
                </p>
              </div>
            )}
            {r.state !== 'ended' && (
              <div className={buttons}>
                {eligible(r) && (
                  <button
                    className="acct-btn-primary"
                    type="button"
                    disabled={!price || !title.trim()}
                    onClick={() => accept([r])}
                  >
                    {t.accept}
                  </button>
                )}
                <button className="acct-btn-secondary" type="button" onClick={() => void submit({ end: r })}>
                  {t.end}
                </button>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

function Transfers({ data, submit }: { data: Market; submit: (action: Action) => Promise<void> }) {
  const t = useMarketText();
  const [payments, setPayments] = useState<Record<string, string>>({});
  const [refs, setRefs] = useState<Record<string, string>>({});
  if (!data.dues.length && !data.transfers.length) return null;
  return (
    <details data-store-settlements className="rounded-xl border border-[var(--border-color)] p-4 space-y-4">
      <summary className="cursor-pointer font-semibold">{t.books}</summary>
      <p style={dim}>{t.settleHint}</p>
      {data.dues.map(({ debtor, creditor, partner, cents, blocked, outgoing }) => {
        const key = `${debtor}/${creditor}/${cents}`,
          reference = refs[key]?.trim() ?? '';
        const value = payments[key] ?? decimal(cents);
        const paid = minorUnits(value);
        const pending = data.transfers.some(
          (r) => r.debtor === debtor && r.creditor === creditor && r.accepted === null
        );
        const title = `@${partner} · ${outgoing ? t.payable : t.receivable} · ¥${decimal(cents)}`;
        return (
          <div key={key} className="space-y-3 break-all">
            <strong>{title}</strong>
            {blocked ? (
              <p style={dim}>{t.reconcile}</p>
            ) : (
              outgoing &&
              !pending && (
                <div className={buttons}>
                  <label className="min-w-0 flex-auto">
                    {t.payable}
                    <input
                      className={input}
                      inputMode="decimal"
                      value={value}
                      onChange={(e) => setPayments({ ...payments, [key]: e.target.value })}
                    />
                  </label>
                  <label className="min-w-0 flex-auto">
                    {t.reference}
                    <input
                      className={input}
                      maxLength={80}
                      autoComplete="off"
                      value={refs[key] ?? ''}
                      onChange={(e) => setRefs({ ...refs, [key]: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="acct-btn-secondary"
                    disabled={
                      !paid || BigInt(paid) > BigInt(cents) || !/^[a-zA-Z0-9_.-]{4,80}$/.test(reference)
                    }
                    onClick={() =>
                      void submit({
                        summary: `${title} · ${t.record} ¥${value} · ${reference}`,
                        transfer: {
                          action: 'record',
                          debtor,
                          creditor,
                          cents: String(paid ?? ''),
                          reference,
                        },
                      })
                    }
                  >
                    {t.record}
                  </button>
                </div>
              )
            )}
          </div>
        );
      })}
      {data.transfers.map((r) => {
        const summary = `@${r.partner} · ${r.outgoing ? t.payable : t.receivable} · ¥${decimal(r.cents)} · ${r.reference}`;
        return (
          <div key={r.id} className="border-t border-[var(--border-color)] pt-3 break-all space-y-2">
            <p>{summary}</p>
            <p style={dim}>
              {new Date(r.created).toLocaleString()} ·{' '}
              {r.accepted === null ? t.unconfirmed : r.accepted ? t.settled : t.refused}
            </p>
            {!r.outgoing && r.accepted === null && (
              <div className={buttons}>
                {(['confirm', 'decline'] as const).map((action) => (
                  <button
                    key={action}
                    type="button"
                    className="acct-btn-secondary"
                    onClick={() => void submit({ summary, transfer: { action, id: r.id } })}
                  >
                    {t[action]}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </details>
  );
}
