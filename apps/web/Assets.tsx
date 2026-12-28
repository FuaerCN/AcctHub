import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import type { FormAnswers } from '../../packages/contracts/forms';
import { catalog, type Offer } from '../../packages/contracts/store';
import { formatCny } from '../../packages/money';
import { words } from './AssetsText';
import { type FormHandle, PurchaseForm } from './Forms';
import { Notice, type Props, post } from './fields';
import { Card } from './manage';
import { api, download, issue } from './shop';

type Local = Props & { lang: string };
type View = Local & {
  due: number;
  onSupport: (id: string) => void;
  admin: boolean;
  onBuy: (item: Offer) => void;
};
const ok = z.object({ ok: z.literal(true) });
const kind = z.enum(['license', 'card']);
const states = z.enum(['claimed', 'reserved', 'refunded', 'revoked']);
const record = z.object({
  id: z.uuid(),
  sku: z.uuid(),
  kind,
  title: z.string(),
  acquired: z.coerce.date(),
  expiresAt: z.coerce.date().nullable(),
  state: z.enum(['revoked', 'active', 'expired', 'due']),
  guide: z.string().nullable(),
  capacity: z.number(),
  days: z.number(),
  renewDays: z.number().nullable(),
  renewRevision: z.number().nullable(),
  filename: z.string().nullable(),
  digest: z.string().nullable(),
  downloadUntil: z.coerce.date().nullable(),
  downloads: z.number().nullable(),
  used: z.number(),
  devices: z.array(z.object({ label: z.string(), fingerprint: z.string(), at: z.coerce.date() })),
  renewals: z.array(
    z.object({ id: z.uuid(), at: z.coerce.date(), days: z.number(), price: z.string(), state: states })
  ),
});
const collection = z.object({ items: z.array(record), more: z.boolean() });
type Asset = z.infer<typeof record>;
const rule = z.object({
  sku: z.uuid(),
  title: z.string(),
  kind,
  revision: z.number(),
  days: z.number(),
  devices: z.number(),
  guide: z.string(),
  filename: z.string().nullable(),
  digest: z.string().nullable(),
  downloads: z.number(),
  downloadDays: z.number(),
  updates: z.boolean(),
});
const money = (cents: string) => `¥${formatCny(BigInt(cents))}`;
function useFavorites(session: string) {
  return useQuery({
    queryKey: ['favorites'],
    queryFn: ({ signal }) => api(z.array(z.uuid()), session, '/assets/favorites', { signal }),
    staleTime: 30000,
  });
}
export function Favorite({ session, t, lang, sku }: Local & { sku: string }) {
  const w = words(lang);
  const client = useQueryClient();
  const saved = useFavorites(session);
  const enabled = saved.data?.includes(sku);
  const toggle = useMutation({
    mutationFn: () => api(ok, session, '/assets/favorites', post({ sku, enabled: !enabled })),
    onSuccess: () => client.invalidateQueries({ queryKey: ['favorites'] }),
  });
  return (
    <>
      <button
        type="button"
        className="plain"
        aria-pressed={!!enabled}
        disabled={saved.isPending || toggle.isPending}
        onClick={() => (saved.error ? void saved.refetch() : toggle.mutate())}
      >
        {saved.error ? t.retry : enabled ? w.remove : w.add}
      </button>
      {toggle.error && <span role="alert">{t[issue(toggle.error)]}</span>}
    </>
  );
}

function Settings({ session, t, lang }: Local) {
  const w = words(lang);
  const [selected, select] = useState('');
  const list = useQuery({
    queryKey: ['asset-rules'],
    queryFn: ({ signal }) => api(z.array(rule), session, '/manage/assets', { signal }),
  });
  const row = list.data?.find((r) => r.sku === selected);
  const save = useMutation({
    mutationFn: (data: FormData) => {
      if (!row) throw new Error('INVALID');
      const filename = String(data.get('filename') ?? '').trim();
      return api(
        ok,
        session,
        '/manage/assets',
        post({
          sku: row.sku,
          revision: row.revision,
          guide: data.get('guide'),
          days: Number(data.get('days')),
          devices: Number(data.get('devices')),
          filename: filename || null,
          digest: String(data.get('digest') ?? '').trim() || null,
          downloads: filename ? Number(data.get('downloads')) : 0,
          downloadDays: filename ? Number(data.get('downloadDays')) : 0,
          updates: !!filename && data.has('updates'),
        })
      );
    },
    onSettled: async () => {
      await list.refetch();
    },
  });
  return (
    <section>
      <h3>{w.settings}</h3>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      <label>
        {w.choice}
        <select
          value={selected}
          disabled={save.isPending}
          onChange={(e) => {
            select(e.target.value);
            save.reset();
          }}
        >
          <option value="">{w.choice}</option>
          {list.data?.map((r) => (
            <option key={r.sku} value={r.sku}>
              {r.title} · {r.sku.slice(0, 8)}
            </option>
          ))}
        </select>
      </label>
      {row && (
        <form
          key={`${row.sku}:${row.revision}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (!save.isPending) save.mutate(new FormData(e.currentTarget));
          }}
        >
          <p>{w.policy}</p>
          {row.kind === 'license' && (
            <>
              <label>
                {w.term}
                <input type="number" name="days" min={0} max={3650} required defaultValue={row.days} />
              </label>
              <label>
                {w.capacity}
                <input type="number" name="devices" min={0} max={100} required defaultValue={row.devices} />
              </label>
            </>
          )}
          <label>
            {w.guide}
            <textarea name="guide" maxLength={2000} defaultValue={row.guide} />
          </label>
          <label>
            {w.filename}
            <input name="filename" maxLength={120} defaultValue={row.filename ?? ''} />
          </label>
          <label>
            {w.digest}
            <input name="digest" pattern="[a-f0-9]{64}" defaultValue={row.digest ?? ''} />
          </label>
          <label>
            {w.downloads}
            <input
              name="downloads"
              type="number"
              min={1}
              max={1000}
              defaultValue={row.downloads || 3}
              required
            />
          </label>
          <label>
            {w.downloadDays}
            <input
              name="downloadDays"
              type="number"
              min={0}
              max={3650}
              defaultValue={row.downloadDays}
              required
            />
          </label>
          <label>
            <input name="updates" type="checkbox" defaultChecked={row.updates} />
            {w.updates}
          </label>
          <small>{w.fileLimit}</small>
          <button type="submit" disabled={save.isPending}>
            {t.save}
          </button>
        </form>
      )}
      <Notice t={t} result={save} />
    </section>
  );
}

function FileDelivery({ session, t, lang, item }: Local & { item: Asset }) {
  const w = words(lang);
  const client = useQueryClient();
  const request = useRef<string | null>(null);
  const get = useMutation({
    mutationFn: async () => {
      request.current ??= crypto.randomUUID();
      if (!item.digest) throw new Error('INVALID');
      const blob = await download(session, item.id, request.current, item.digest);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = item.filename ?? 'download';
      try {
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
      request.current = null;
    },
    onError: (error) => {
      if (issue(error) === 'STALE') request.current = null;
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['assets'] }),
  });
  return (
    <section>
      <strong>{item.filename}</strong> · {w.downloads} {item.used}/{item.downloads}
      <p>
        {w.digest} <code style={{ overflowWrap: 'anywhere' }}>{item.digest}</code>
      </p>
      {item.downloadUntil && (
        <p>
          {t.expires} {item.downloadUntil.toLocaleString(lang)}
        </p>
      )}
      <small>{w.fileLimit}</small>
      <button
        type="button"
        disabled={
          get.isPending ||
          (!request.current && item.used >= (item.downloads ?? 0)) ||
          !!(item.downloadUntil && item.downloadUntil.getTime() <= Date.now())
        }
        onClick={() => get.mutate()}
      >
        {get.isPending ? t.busy : get.error ? t.retry : w.saveFile}
      </button>
      {get.error && <p role="alert">{t[issue(get.error)]}</p>}
    </section>
  );
}

function Devices({ session, t, lang, item }: Local & { item: Asset }) {
  const w = words(lang);
  const client = useQueryClient();
  const operation = useMutation({
    mutationFn: (
      input:
        | { action: 'activate' | 'verify'; device: string; label?: string }
        | { action: 'detach'; fingerprint: string }
    ) => api(z.object({ active: z.boolean() }), session, `/assets/${item.id}/license`, post(input)),
    onSuccess: () => client.invalidateQueries({ queryKey: ['assets'] }),
  });
  return (
    <section>
      <h4>
        {w.devices} {item.devices.length}/{item.capacity}
      </h4>
      {item.devices.map((d) => (
        <div className="between" key={d.fingerprint}>
          <span>
            {d.label} · {d.at.toLocaleString(lang)}
          </span>
          <button
            type="button"
            className="plain"
            disabled={operation.isPending}
            onClick={() => operation.mutate({ action: 'detach', fingerprint: d.fingerprint })}
          >
            {w.detach}
          </button>
        </div>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const device = String(data.get('device')).trim(),
            label = String(data.get('label')).trim();
          if (!operation.isPending)
            operation.mutate(label ? { action: 'activate', device, label } : { action: 'verify', device });
        }}
      >
        <label>
          {w.device}
          <input name="device" required maxLength={160} autoComplete="off" />
        </label>
        <label>
          {w.label}
          <input name="label" required maxLength={64} />
        </label>
        <button type="submit" disabled={operation.isPending}>
          {w.activate}
        </button>
        <button
          type="button"
          className="plain"
          disabled={operation.isPending}
          onClick={(e) => {
            const form = e.currentTarget.form;
            if (!form) return;
            const device = String(new FormData(form).get('device')).trim();
            operation.mutate({ action: 'verify', device });
          }}
        >
          {w.verify}
        </button>
      </form>
      {operation.error && <p role="alert">{t[issue(operation.error)]}</p>}
      {operation.data && (
        <p role="status">
          {operation.variables?.action === 'detach' ? t.saved : operation.data.active ? w.active : w.invalid}
        </p>
      )}
    </section>
  );
}

const intent = z.object({ requestId: z.uuid(), expectedCents: z.string(), revision: z.int().positive() });
function Renewal({ session, t, lang, item, offer }: Local & { item: Asset; offer?: Offer }) {
  const w = words(lang);
  const client = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const form = useRef<FormHandle>(null);
  const storageKey = `accthub.renew.${item.id}`;
  const [pending, setPending] = useState(() => {
    try {
      return intent.safeParse(JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')).data;
    } catch {
      return undefined;
    }
  });
  const answers = useRef<FormAnswers | undefined>(undefined);
  const pay = useMutation({
    mutationFn: async () => {
      const cmd =
        pending ??
        intent.parse({
          requestId: crypto.randomUUID(),
          revision: item.renewRevision,
          expectedCents: offer?.price,
        });
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(cmd));
      } catch {
        throw new Error('STORAGE');
      }
      setPending(cmd);
      return api(
        z.object({ id: z.uuid(), state: states }),
        session,
        `/assets/${item.id}/renew`,
        post({ ...cmd, form: answers.current })
      );
    },
    onSettled: async (_, error) => {
      answers.current = undefined;
      if (!error || !['INTERNAL', 'UNAUTHORIZED', 'RATE_LIMITED', 'STORAGE'].includes(issue(error))) {
        setPending(undefined);
        try {
          sessionStorage.removeItem(storageKey);
        } catch {
          /* 服务端仍按原号保证幂等。 */
        }
      }
      for (const key of ['assets', 'store', 'orders', 'seats'])
        await client.invalidateQueries({ queryKey: [key] });
    },
  });
  const enabled =
    offer && offer.available > 0 && !!item.renewDays && !item.renewals.some((r) => r.state === 'reserved');
  return (
    <>
      {(enabled || pending) && (
        <details open={!!pending || expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
          <summary>
            {w.renew} · {money(pending?.expectedCents ?? offer?.price ?? '0')} · {item.renewDays} {w.days}
          </summary>
          <p>{w.caution}</p>
          {expanded && !pending && offer?.hasForm && (
            <PurchaseForm key={offer.sku} ref={form} sku={offer.sku} session={session} t={t} lang={lang} />
          )}
          {pending && !pay.isPending && <p role="alert">{w.pending}</p>}
          <button
            type="button"
            disabled={pay.isPending}
            onClick={() => {
              if (!pending && offer?.hasForm && !form.current) return;
              const answer = !pending && offer?.hasForm ? form.current?.capture() : undefined;
              if (answer === false) return;
              answers.current = answer;
              pay.mutate();
            }}
          >
            {pay.isPending ? t.busy : pending ? t.retry : w.confirm}
          </button>
        </details>
      )}
      {pay.error && <p role="alert">{t[issue(pay.error)]}</p>}
      {pay.data && (
        <p role="status">
          {pay.data.state === 'reserved' ? t.reviewLabel : t[pay.data.state]} · {pay.data.id}
        </p>
      )}
      {!!item.renewals.length && (
        <details>
          <summary>{w.history}</summary>
          {item.renewals.map((r) => (
            <p key={r.id}>
              {r.at.toLocaleDateString(lang)} · {r.days} {w.days} · {money(r.price)} · {t[r.state]}{' '}
              <code>{r.id}</code>
            </p>
          ))}
        </details>
      )}
    </>
  );
}

const batchRows = z
  .array(intent.extend({ id: z.uuid() }))
  .min(2)
  .max(10);
function BatchRenewal({ session, lang, t, items, offers }: Local & { items: Asset[]; offers: Offer[] }) {
  const w = words(lang),
    client = useQueryClient();
  const [selected, select] = useState<string[]>([]);
  const choices = items.flatMap((item) => {
    const offer = offers.find((o) => o.sku === item.sku);
    if (
      !offer ||
      offer.hasForm ||
      offer.available < 1 ||
      item.kind !== 'license' ||
      !item.renewRevision ||
      !item.renewDays ||
      item.state === 'revoked' ||
      item.renewals.some((r) => r.state === 'reserved')
    )
      return [];
    return [
      {
        id: item.id,
        title: item.title,
        days: item.renewDays,
        revision: item.renewRevision,
        expectedCents: offer.price,
      },
    ];
  });
  const rows = choices.filter((r) => selected.includes(r.id));
  const key = `accthub.batch.${items
    .map((i) => i.id)
    .sort()
    .join('.')}`;
  const [pending, setPending] = useState(() => {
    try {
      return batchRows.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data;
    } catch {
      return undefined;
    }
  });
  const pay = useMutation({
    mutationFn: async () => {
      const cmd = pending ?? batchRows.parse(rows.map((r) => ({ ...r, requestId: crypto.randomUUID() })));
      try {
        if (!pending && cmd.some((r) => sessionStorage.getItem(`accthub.renew.${r.id}`)))
          throw new Error('STORAGE');
        sessionStorage.setItem(key, JSON.stringify(cmd));
      } catch {
        throw new Error('STORAGE');
      }
      setPending(cmd);
      return api(
        z.array(z.object({ id: z.uuid(), state: states })).length(cmd.length),
        session,
        '/assets/renew',
        post(cmd)
      );
    },
    onSettled: async (_, error) => {
      if (!error || !['INTERNAL', 'UNAUTHORIZED', 'RATE_LIMITED', 'STORAGE'].includes(issue(error))) {
        setPending(undefined);
        select([]);
        try {
          sessionStorage.removeItem(key);
        } catch {
          /* 原请求号可再次核对。 */
        }
      }
      for (const name of ['assets', 'store', 'orders', 'seats'])
        await client.invalidateQueries({ queryKey: [name] });
    },
  });
  if (choices.length < 2 && !pending) return null;
  const order = pending ?? rows;
  const total = money(order.reduce((sum, r) => sum + BigInt(r.expectedCents), 0n).toString());
  return (
    <details open={pending ? true : undefined}>
      <summary>{w.batch}</summary>
      <p>{w.caution}</p>
      {choices.map((r) => (
        <div key={r.id}>
          <label>
            <input
              type="checkbox"
              checked={order.some((i) => i.id === r.id)}
              disabled={!!pending || pay.isPending || (rows.length >= 10 && !selected.includes(r.id))}
              onChange={() => {
                pay.reset();
                select((ids) => (ids.includes(r.id) ? ids.filter((id) => id !== r.id) : [...ids, r.id]));
              }}
            />
            {r.title} · {r.id.slice(-8)} · {r.days} {w.days} · {money(r.expectedCents)}
          </label>
        </div>
      ))}
      {pending && !pay.isPending && <p role="alert">{w.pending}</p>}
      <button type="button" disabled={order.length < 2 || pay.isPending} onClick={() => pay.mutate()}>
        {pending ? t.retry : w.batch} ({order.length}) · {total}
      </button>
      {pay.data?.some((r) => r.state === 'reserved') ? (
        <p role="status">{t.reviewLabel}</p>
      ) : (
        <Notice t={t} result={pay} />
      )}
    </details>
  );
}
function Library({ session, t, lang, admin, onBuy, onSupport, due }: View) {
  const w = words(lang);
  const [page, setPage] = useState(0);
  const [q, search] = useState('');
  const [filter, choose] = useState(due ? 'due' : 'all');
  const [sku, select] = useState('');
  const listing = useQuery({
    queryKey: ['assets', page, q, filter],
    queryFn: ({ signal }) =>
      api(collection, session, `/assets?${new URLSearchParams({ page: String(page), q, filter })}`, {
        signal,
      }),
  });
  const store = useQuery({
    queryKey: ['store'],
    queryFn: ({ signal }) => api(catalog, session, '/store', { signal }),
  });
  const favorite = useFavorites(session);
  const offers = store.data?.offers ?? [];
  const params = { session, t, lang };
  return (
    <>
      <section>
        <h3>{w.favorites}</h3>
        <label>
          {w.choice}
          <select value={sku} onChange={(e) => select(e.target.value)}>
            <option value="">{w.choice}</option>
            {offers.map((o) => (
              <option key={o.sku} value={o.sku}>
                {o.title} · {money(o.price)}
              </option>
            ))}
          </select>
        </label>
        {sku && <Favorite {...params} sku={sku} />}
        {favorite.error && <p role="alert">{t[issue(favorite.error)]}</p>}
        {favorite.data?.map((id) => {
          const offer = offers.find((o) => o.sku === id);
          return (
            <div className="between" key={id}>
              <span>{offer ? `${offer.title} · ${money(offer.price)}` : w.unavailable}</span>
              {offer && (
                <button type="button" disabled={offer.available < 1} onClick={() => onBuy(offer)}>
                  {w.again}
                </button>
              )}
              <Favorite {...params} sku={id} />
            </div>
          );
        })}
      </section>
      <button
        id="due-assets"
        type="button"
        aria-pressed={filter === 'due'}
        onClick={() => {
          search('');
          setPage(0);
          choose('due');
        }}
      >
        {w.due}
      </button>
      <form
        key={q}
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          search(String(new FormData(e.currentTarget).get('search') ?? '').trim());
          setPage(0);
        }}
      >
        <input
          aria-label={w.lookup}
          name="search"
          defaultValue={q}
          maxLength={120}
          placeholder={t.orderSearch}
        />
        <select
          aria-label={w.hub}
          value={filter}
          onChange={(e) => {
            choose(e.target.value);
            setPage(0);
          }}
        >
          {(['all', 'card', 'license', 'subscription', 'download', 'due', 'expired', 'revoked'] as const).map(
            (k) => (
              <option key={k} value={k}>
                {k === 'revoked' ? t.revoked : w[k]}
              </option>
            )
          )}
        </select>
        <button type="submit">{t.search}</button>
        <button
          type="button"
          className="plain"
          disabled={listing.isFetching}
          onClick={() => {
            void listing.refetch();
            void store.refetch();
          }}
        >
          {t.refresh}
        </button>
      </form>
      {listing.isPending && <p>{t.busy}</p>}
      {listing.error && <p role="alert">{t[issue(listing.error)]}</p>}
      {listing.data?.items.length === 0 && <p>{t.empty}</p>}
      {listing.data && (
        <BatchRenewal
          key={listing.data.items.map((i) => i.id).join('.')}
          {...params}
          items={listing.data.items}
          offers={offers}
        />
      )}
      {listing.data?.items.map((item) => {
        const offer = offers.find((o) => o.sku === item.sku);
        const active = item.state === 'active' || item.state === 'due';
        return (
          <article key={item.id} style={{ overflowWrap: 'anywhere' }}>
            <div className="between">
              <strong>{item.title}</strong>
              <span>
                {w[item.kind]} · {item.state === 'revoked' ? t.revoked : w[item.state]}
              </span>
            </div>
            <code>{item.id}</code>
            <p>
              {w.acquired} {item.acquired.toLocaleString(lang)}
            </p>
            {item.state !== 'revoked' && (
              <button type="button" className="plain" onClick={() => onSupport(item.id)}>
                {t.support}
              </button>
            )}
            {item.expiresAt && (
              <p>
                {t.expires} {item.expiresAt.toLocaleString(lang)}
              </p>
            )}
            {active && item.guide && <p style={{ whiteSpace: 'pre-wrap' }}>{item.guide}</p>}
            {active && item.kind === 'card' && <Card session={session} t={t} id={item.id} />}
            {active && item.capacity > 0 && <Devices {...params} item={item} />}
            {active && item.filename && <FileDelivery {...params} item={item} />}
            {item.days > 0 && <Renewal {...params} item={item} offer={offer} />}
            {offer && (
              <button
                type="button"
                className="plain"
                disabled={offer.available < 1}
                onClick={() => onBuy(offer)}
              >
                {w.again} · {money(offer.price)}
              </button>
            )}
          </article>
        );
      })}
      <div className="buttons">
        <button type="button" className="plain" disabled={!page} onClick={() => setPage((n) => n - 1)}>
          {t.previous}
        </button>
        <button
          type="button"
          className="plain"
          disabled={!listing.data?.more}
          onClick={() => setPage((n) => n + 1)}
        >
          {t.next}
        </button>
      </div>
      {admin && <Settings {...params} />}
    </>
  );
}
export default function Assets(props: View & { expanded?: boolean }) {
  const [open, setOpen] = useState(!!props.expanded);
  return (
    <details id="assets" open={props.expanded} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {words(props.lang).hub}
        {props.due > 0 && (
          <strong>
            {' '}
            · {words(props.lang).due} ({props.due})
          </strong>
        )}
      </summary>
      {open && <Library {...props} />}
    </details>
  );
}
