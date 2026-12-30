import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { formatCny, parseCny } from '../../packages/money';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { supplyLabels } from './SupplyText';
import { api, issue } from './shop';

const n = z.number().int(),
  s = z.string(),
  id = z.uuid();
const product = z.object({
  sku: id,
  title: s,
  price: s,
  cost: s,
  memberBps: n.nullable(),
  version: n,
  kind: s,
  published: z.boolean(),
  available: n,
  reorderAt: n,
  instant: z.boolean(),
  warrantyDays: n,
  volume: n,
  suggested: n,
  leadHours: n.nullable(),
  leadSamples: n,
  expired: n,
  usable: n,
  atRisk: n,
  demand: n,
  awaiting: z.boolean(),
});
const batch = z.object({
  sku: id,
  id,
  title: s,
  source: s,
  acquiredAt: s,
  expiresAt: s.nullable(),
  closedAt: s.nullable(),
  quantity: n,
  unitCost: s,
  reason: s.nullable(),
  withdrawn: n.nullable(),
  upstreamRequest: id.nullable(),
  bad: n,
  reserved: n,
  delivered: n,
  remaining: n,
});
const supplier = z.object({
  source: s,
  attempts: n,
  manual: z.boolean(),
  samples: n,
  score: n.nullable(),
  imported: n,
  pending: n,
  bad: n,
  avgCost: s.nullable(),
  p95: s.nullable(),
});
const report = z.object({
  products: z.array(product),
  batches: z.array(batch),
  suppliers: z.array(supplier),
  configError: z.boolean(),
  more: z.boolean(),
  moreBatches: z.boolean(),
});
const money = (v: string | bigint) => `¥${formatCny(BigInt(v))}`;
const percent = (value: number, total: number) => (total ? `${((100 * value) / total).toFixed(1)}%` : '—');
const val = (f: FormData, key: string) => String(f.get(key) ?? '').trim();
function Trace({ session, t, lang }: Props & { lang: string }) {
  const w = supplyLabels(lang);
  const [order, setOrder] = useState(''),
    [page, go] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const result = useQuery({
    queryKey: ['supply-trace', order, page],
    enabled: !!order,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api(
        z.object({
          items: z.array(
            batch
              .pick({
                id: true,
                sku: true,
                title: true,
                source: true,
                acquiredAt: true,
                upstreamRequest: true,
                expiresAt: true,
                closedAt: true,
              })
              .extend({ active: z.boolean(), replaced: n })
          ),
          more: z.boolean(),
        }),
        session,
        `/manage/supply/trace?order=${order}&page=${page}`,
        { signal }
      ),
  });
  return (
    <div id="supply-trace">
      <h3>{w('trace')}</h3>
      <form
        className="inline"
        onSubmit={(event) => {
          event.preventDefault();
          const input = id.safeParse(val(new FormData(event.currentTarget), 'order'));
          setInvalid(!input.success);
          if (!input.success) {
            setOrder('');
            return;
          }
          if (input.data === order && page === 0) void result.refetch();
          go(0);
          setOrder(input.data);
        }}
      >
        <input
          name="order"
          required
          maxLength={36}
          autoComplete="off"
          aria-label={t.orderNumber}
          placeholder={t.orderNumber}
          onChange={() => {
            setOrder('');
            setInvalid(false);
          }}
        />
        <button type="submit" disabled={result.isFetching}>
          {w('find')}
        </button>
      </form>
      {invalid && <p role="alert">{t.INVALID}</p>}
      {result.error && <p role="alert">{t[issue(result.error)]}</p>}
      {result.isFetching && <p>{t.busy}</p>}
      {result.data && !result.data.items.length && <p role="status">{w('noTrace')}</p>}
      {result.data?.items.map((row) => (
        <article key={row.id} data-trace-batch={row.id}>
          <b>
            {row.title} · {row.source || '—'}
          </b>
          <code>{row.id}</code>
          <p>
            {row.active && <strong>{w('current')} </strong>}
            {w('bad')} {row.replaced} · {new Date(row.acquiredAt).toLocaleString(lang)}
          </p>
          {row.upstreamRequest && (
            <p>
              {w('purchase')} <code>{row.upstreamRequest}</code>
            </p>
          )}
          {row.expiresAt && (
            <p>
              {w('untilDate')} {new Date(row.expiresAt).toLocaleString(lang)}
            </p>
          )}
          {row.closedAt && (
            <p>
              {w('closed')} · {new Date(row.closedAt).toLocaleString(lang)}
            </p>
          )}
          <Orders row={row} session={session} lang={lang} t={t} />
        </article>
      ))}
      {result.data && (page > 0 || result.data.more) && (
        <div className="buttons">
          <button type="button" disabled={result.isFetching || page === 0} onClick={() => go(page - 1)}>
            {t.previous}
          </button>
          <button
            type="button"
            disabled={result.isFetching || !result.data.more}
            onClick={() => go(page + 1)}
          >
            {t.next}
          </button>
        </div>
      )}
    </div>
  );
}
function Orders({ row, t, lang, session }: Props & { row: { id: string; sku: string }; lang: string }) {
  const [opened, setOpened] = useState(false);
  const [page, go] = useState(0);
  const w = supplyLabels(lang);
  const result = useQuery({
    queryKey: ['supply-orders', row.sku, row.id, page],
    enabled: opened,
    queryFn: ({ signal }) =>
      api(
        z.object({ items: z.array(z.object({ id, replaced: z.boolean() })), more: z.boolean() }),
        session,
        `/manage/supply/orders?sku=${row.sku}&batch=${row.id}&page=${page}`,
        { signal }
      ),
  });
  return (
    <details onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>{w('affected')}</summary>
      {result.error && <p role="alert">{t[issue(result.error)]}</p>}
      {result.isFetching && <p>{t.busy}</p>}
      {result.data?.items.map((item) => (
        <p key={item.id}>
          <code>{item.id}</code> {item.replaced && w('bad')}
        </p>
      ))}
      {result.data && (
        <div className="buttons">
          <button type="button" disabled={!page || result.isFetching} onClick={() => go(page - 1)}>
            {t.previous}
          </button>
          <button
            type="button"
            disabled={!result.data.more || result.isFetching}
            onClick={() => go(page + 1)}
          >
            {t.next}
          </button>
        </div>
      )}
    </details>
  );
}
function parse(value: string) {
  if (!value) return undefined;
  try {
    const result = parseCny(value);
    if (result < 0n || result > 999999999999n) return null;
    return result;
  } catch {
    return null;
  }
}
function StockInput({
  session,
  t,
  lang,
  item,
  done,
}: { item: z.infer<typeof product>; lang: string; done: () => Promise<void> } & Props) {
  const w = supplyLabels(lang);
  const ref = useRef<HTMLFormElement>(null);
  const save = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      if (!ref.current) throw new Error('INVALID');
      const form = new FormData(ref.current);
      const until = val(form, 'until');
      const data = {
        mode: 'restock',
        sku: item.sku,
        version: item.version,
        source: val(form, 'source'),
        expiresAt: until ? new Date(until).toISOString() : undefined,
        codes: val(form, 'codes')
          .split(/\r?\n/)
          .filter((c) => c.trim()),
      };
      return api(z.object({ ok: z.literal(true) }), session, '/manage/supply', post(data));
    },
    onSuccess: async () => {
      ref.current?.reset();
      await done();
    },
  });
  return (
    <form
      ref={ref}
      onSubmit={(e) => {
        e.preventDefault();
        if (!save.isPending) save.mutate();
      }}
    >
      <label>
        {w('source')}
        <input name="source" autoComplete="off" maxLength={80} required />
      </label>
      <label>
        {w('until')}
        <input type="datetime-local" name="until" />
      </label>
      <label>
        {t.codes}
        <textarea name="codes" rows={3} autoComplete="off" spellCheck={false} required />
      </label>
      <button type="submit" disabled={save.isPending}>
        {t.addCards}
      </button>
      <Notice t={t} result={save} />
    </form>
  );
}

export default function Supply({
  session,
  lang,
  t,
  duty,
}: Props & { lang: string; duty?: 'operations' | 'warehouse' | 'procurement' }) {
  const edit = !duty || duty === 'operations';
  const warehouse = !duty || duty === 'warehouse';
  const w = supplyLabels(lang);
  const client = useQueryClient();
  const [page, setPage] = useState(0),
    [batches, setBatches] = useState(0);
  const [selected, select] = useState<string[]>([]);
  const [price, setPrice] = useState(''),
    [cost, setCost] = useState(''),
    [fee, setFee] = useState('');
  const [threshold, setThreshold] = useState(''),
    [warranty, setWarranty] = useState('');
  const [delivery, setDelivery] = useState('');
  const query = useQuery({
    queryKey: ['supply', page, batches],
    queryFn: ({ signal }) =>
      api(report, session, `/manage/supply?page=${page}&batches=${batches}`, { signal }),
  });
  const refresh = async () => {
    select([]);
    await client.invalidateQueries({
      predicate: ({ queryKey }) =>
        [
          'supply',
          'supply-orders',
          'manage',
          'store',
          'public',
          'desk',
          'notification-watches',
          'upstream',
          'pricing',
          'finance',
          'groups',
        ].includes(String(queryKey[0])),
    });
  };
  const save = useMutation({
    mutationFn: (body: object) =>
      api(z.object({ ok: z.literal(true) }), session, '/manage/supply', post(body)),
    onSuccess: refresh,
    onError: (e) => {
      if (issue(e) === 'STALE') void refresh();
    },
  });
  const busy = save.isPending || query.isFetching;
  const data = query.data;
  const sale = parse(price),
    purchase = parse(cost),
    fees = parse(fee);
  const invalid = [sale, purchase, fees].includes(null) || sale === 0n;
  const selectedItems = data?.products.filter((p) => selected.includes(p.sku)) ?? [];
  const preview = (item: z.infer<typeof product>, member = false) => {
    const list = sale ?? BigInt(item.price),
      base = purchase ?? BigInt(item.cost),
      gross = list - base;
    const saving = member && gross > 0n ? (gross * BigInt(item.memberBps ?? 0)) / 10000n : 0n;
    return list - (saving >= list ? list - 1n : saving) - base - (fees ?? 0n);
  };
  const over = selectedItems.some((p) => (sale ?? BigInt(p.price)) < (purchase ?? BigInt(p.cost)));
  const navigation = (value: number, more: boolean, go: (value: number) => void) => (
    <div className="buttons">
      <button className="plain" type="button" disabled={busy || !value} onClick={() => go(value - 1)}>
        {t.previous}
      </button>
      <small>{value + 1}</small>
      <button className="plain" type="button" disabled={busy || !more} onClick={() => go(value + 1)}>
        {t.next}
      </button>
    </div>
  );
  return (
    <section id="supply">
      <div className="between">
        <h2>{w('heading')}</h2>
        <button type="button" disabled={busy} onClick={() => query.refetch()}>
          {t.refresh}
        </button>
      </div>
      <Trace session={session} lang={lang} t={t} />
      {query.isPending && <p>{t.busy}</p>}
      {query.error && <p role="alert">{t[issue(query.error)]}</p>}
      {save.error && issue(save.error) === 'CONFLICT' ? (
        <p role="alert">{w('blocked')}</p>
      ) : (
        <Notice t={t} result={save} />
      )}
      {data && (
        <>
          {edit && (
            <>
              <p>{w('hint')}</p>
              <form
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (!busy && !invalid && !over && selectedItems.length && (await askDecision(w('apply'))))
                    save.mutate({
                      mode: 'edit',
                      items: selectedItems.map(({ sku, version }) => ({ sku, version })),
                      price: sale?.toString(),
                      cost: purchase?.toString(),
                      reorderAt: threshold ? Number(threshold) : undefined,
                      instant: delivery ? delivery === 'instant' : undefined,
                      warrantyDays: warranty ? Number(warranty) : undefined,
                    });
                }}
              >
                <div className="grid">
                  <label>
                    {t.price}
                    <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
                  </label>
                  <label>
                    {t.cost}
                    <input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
                  </label>
                  <label>
                    {w('fee')}
                    <input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
                  </label>
                  <label>
                    {w('warn')}
                    <input
                      type="number"
                      min={0}
                      max={1000000}
                      value={threshold}
                      onChange={(e) => setThreshold(e.target.value)}
                    />
                  </label>
                  <label>
                    {w('warranty')}
                    <input
                      type="number"
                      min={0}
                      max={3650}
                      value={warranty}
                      onChange={(e) => setWarranty(e.target.value)}
                    />
                  </label>
                  <label>
                    {w('delivery')}
                    <select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
                      <option value="">{w('keep')}</option>
                      <option value="manual">{w('manual')}</option>
                      <option value="instant">{w('instant')}</option>
                    </select>
                  </label>
                </div>
                {(invalid || over) && <p role="alert">{invalid ? t.INVALID : t.BELOW_COST}</p>}
                <button
                  type="submit"
                  disabled={
                    busy ||
                    invalid ||
                    over ||
                    !selectedItems.length ||
                    !(price || cost || threshold || warranty || delivery)
                  }
                >
                  {w('edit')} · {selectedItems.length}
                </button>
              </form>
            </>
          )}
          <small>{w('forecast')}</small>
          {!data.products.length && <p>{t.empty}</p>}
          <div className="grid">
            {data.products.map((item) => (
              <article key={item.sku} data-supply-sku={item.sku}>
                {edit ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={selected.includes(item.sku)}
                      disabled={busy}
                      onChange={(e) =>
                        select(
                          e.target.checked
                            ? [...selected, item.sku]
                            : selected.filter((key) => key !== item.sku)
                        )
                      }
                    />
                    {item.title}
                  </label>
                ) : (
                  <b>{item.title}</b>
                )}
                {!item.published && <small>{w('unavailable')} · </small>}
                {item.usable <= item.reorderAt && <strong>{w('low')}</strong>}
                <p>
                  {t.stock} {item.usable} · {w('warn')} {item.reorderAt} · {w('warranty')} {item.warrantyDays}{' '}
                  · {w(item.instant ? 'instant' : 'manual')}
                </p>
                <p>
                  {w('sold')} {item.volume} · {w('cover')}{' '}
                  {item.volume ? ((item.usable * 7) / item.volume).toFixed(1) : w('none')}
                </p>
                <p>
                  {w('lead')} {item.leadHours ?? w('none')} · {w('samples')} {item.leadSamples}
                </p>
                {(item.expired > 0 || item.atRisk > 0) && (
                  <p>
                    {w('expired')} {item.expired} · {w('atRisk')} {item.atRisk}
                  </p>
                )}
                <p>
                  {w('demand')} {item.demand} ·{' '}
                  <strong data-suggested={item.suggested}>
                    {w('suggested')} {item.suggested}
                  </strong>
                  {item.awaiting && <small>{w('awaiting')}</small>}
                </p>
                <p>
                  {t.price} {money(item.price)} · {t.cost} {money(item.cost)}
                </p>
                {!invalid && (
                  <strong>
                    {w('preview')} {money(preview(item))}
                  </strong>
                )}
                {!invalid && !!item.memberBps && (
                  <p>
                    {w('member')} {money(preview(item, true))}
                  </p>
                )}
                {edit && (
                  <details>
                    <summary>{w('copy')}</summary>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (busy) return;
                        const f = new FormData(e.currentTarget);
                        const form = e.currentTarget;
                        const title = val(f, 'title');
                        if (form.dataset.title !== title || !form.dataset.request) {
                          form.dataset.title = title;
                          form.dataset.request = crypto.randomUUID();
                        }
                        save.mutate(
                          {
                            mode: 'copy',
                            sku: item.sku,
                            version: item.version,
                            title,
                            requestId: form.dataset.request,
                          },
                          {
                            onSuccess: () => {
                              delete form.dataset.request;
                              form.reset();
                            },
                          }
                        );
                      }}
                    >
                      <label>
                        {t.title}
                        <input name="title" required maxLength={160} />
                      </label>
                      <button disabled={busy} type="submit">
                        {t.save}
                      </button>
                    </form>
                  </details>
                )}
                {warehouse && item.kind === 'card' && (
                  <details>
                    <summary>{t.addCards}</summary>
                    <StockInput item={item} lang={lang} t={t} session={session} done={refresh} />
                  </details>
                )}
              </article>
            ))}
          </div>
          {navigation(page, data.more, (n) => {
            select([]);
            setPage(n);
          })}
          <h3>{w('batch')}</h3>
          {!data.batches.length && <p>{t.empty}</p>}
          {data.batches.map((row) => (
            <article key={`${row.sku}:${row.id}`}>
              <b>
                {row.title} · {row.source || '—'}
              </b>
              <code>{row.id}</code>
              <p>
                {new Date(row.acquiredAt).toLocaleString(lang)} · {w('imported')} {row.quantity} ×{' '}
                {money(row.unitCost)}
              </p>
              {row.upstreamRequest && (
                <p>
                  {w('purchase')} <code>{row.upstreamRequest}</code>
                </p>
              )}
              <p>
                {w('held')} {row.reserved} · {w('delivered')} {row.delivered} · {t.stock} {row.remaining} ·{' '}
                {w('bad')} {row.bad} ({percent(row.bad, row.bad + row.delivered)})
              </p>
              {row.expiresAt && (
                <p>
                  {new Date(row.expiresAt).toLocaleString(lang)}{' '}
                  {!row.closedAt && Date.parse(row.expiresAt) <= Date.now() + 7 * 86400000 && (
                    <strong>{w('near')}</strong>
                  )}
                </p>
              )}
              {row.bad + row.reserved + row.delivered > 0 && (
                <Orders row={row} session={session} lang={lang} t={t} />
              )}
              {row.closedAt ? (
                <p>
                  {w('closed')} {row.withdrawn} · {row.reason}
                </p>
              ) : (
                warehouse &&
                row.remaining > 0 && (
                  <details>
                    <summary>{w('isolate')}</summary>
                    <form
                      onSubmit={async (event) => {
                        event.preventDefault();
                        if (!busy && (await askDecision(w('irreversible'))))
                          save.mutate({
                            mode: 'isolate',
                            sku: row.sku,
                            id: row.id,
                            reason: val(new FormData(event.currentTarget), 'reason'),
                          });
                      }}
                    >
                      <label>
                        {w('reason')}
                        <input name="reason" maxLength={240} required />
                      </label>
                      <button type="submit" disabled={busy || row.reserved > 0}>
                        {w('isolate')}
                      </button>
                      {row.reserved > 0 && <p>{w('blocked')}</p>}
                    </form>
                  </details>
                )
              )}
            </article>
          ))}
          {navigation(batches, data.moreBatches, setBatches)}
          <h3>{w('quality')}</h3>
          <small>{w('calculation')}</small>
          {data.configError && <p role="alert">{w('configError')}</p>}
          {!data.suppliers.length && <p>{w('none')}</p>}
          {data.suppliers.map((row) => (
            <article key={String(row.manual) + row.source}>
              <b>
                {row.source} · {w(row.manual ? 'offline' : 'online')}
              </b>
              <p>
                <strong data-supplier-score={row.score ?? 'none'}>
                  {w('score')} {row.score === null ? w('none') : `${row.score}/100`}
                </strong>{' '}
                · {w('samples')} {row.samples} · {w('bad')} {row.bad} ({percent(row.bad, row.samples)})
              </p>
              {row.pending > 0 ? (
                <p>{w('verifySupply')}</p>
              ) : row.bad > 0 || row.attempts > row.imported ? (
                <p>{w('compare')}</p>
              ) : row.score === null ? (
                <p>{w('gather')}</p>
              ) : null}
              {!row.manual && (
                <>
                  <p>
                    {w('rate')} {row.imported}/{row.attempts} ({percent(row.imported, row.attempts)}) ·{' '}
                    {w('pending')} {row.pending}
                  </p>
                  <p>
                    {w('avg')} {row.avgCost ? money(row.avgCost) : '—'} · {w('p95')} {row.p95 ?? '—'}
                  </p>
                </>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
