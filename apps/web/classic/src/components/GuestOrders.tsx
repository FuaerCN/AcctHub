import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { journey } from '../../../JourneyText';
import { RefundQueue } from '../../../RefundQueue';
import { api, download } from '../../../shop';
import { cancelPayment, resumeCheckout } from '../api/direct-payment';
import {
  forgetGuestReceipt,
  type GuestReceipt,
  guestReceipts,
  saveGuestReceipt,
} from '../api/guest-checkout';
import { getAuthToken } from '../api/http';
import { shop } from '../api/platform';
import { host } from '../host';
import { useI18n } from '../i18n';
import { cartKey, updateCart } from '../lib/cart';
import { useDisplayCurrency } from '../lib/currency';
import { toast } from '../lib/toast';
import { openConfirm } from './ConfirmDialog';
import { dictionary } from './commerce-copy';
import { GuestCashier } from './GuestCashier';
import { GuestMailbox } from './GuestMailbox';
import { words } from './guest-words';
import { orderActionLabels } from './OrderActions';
import { OrderProgress } from './OrderProgress';

const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
const button =
  'px-4 py-2 rounded-xl border border-[var(--border-color)] text-sm font-medium cursor-pointer disabled:opacity-50';
const primary = { background: 'var(--accent)', color: '#fff', borderColor: 'transparent' };
const order = z.object({
  id: z.uuid(),
  title: z.string(),
  reviewPending: z.boolean().optional(),
  kind: z.string().optional(),
  state: z.enum(['reserved', 'claimed', 'refunded', 'revoked']),
  cents: z.string(),
});
const receipt = z.object({
  checkout: z
    .object({
      requestId: z.uuid(),
      title: z.string(),
      cents: z.string(),
      state: z.enum(['pending', 'paid', 'cancelled', 'expired', 'unallocated']),
    })
    .nullish(),
  sku: z.uuid(),
  slug: z.string(),
  requestId: z.uuid().nullish(),
  orders: z.array(order),
});
const history = z.object({
  more: z.boolean(),
  enabled: z.boolean(),
  items: z.array(z.object({ buyer: z.uuid(), sku: z.uuid(), email: z.string(), requestId: z.uuid() })),
});
const item = z.object({
  id: z.uuid(),
  guide: z.string().nullish(),
  filename: z.string().nullish(),
  digest: z.string().nullish(),
  capacity: z.number().nullish(),
  state: z.string(),
});
const ticket = z.object({
  id: z.coerce.number(),
  revision: z.number(),
  action: z.string(),
  messages: z.array(z.object({ body: z.string(), revision: z.number() })).nullish(),
});
function useWords() {
  const { locale } = useI18n();
  return words[locale];
}
export function GuestOrders({ member = false }: { member?: boolean }) {
  const { locale } = useI18n();
  const w = useWords();
  const [entries, setEntries] = useState<GuestReceipt[]>([]);
  const [mailShop, setMailShop] = useState('');
  const [more, setMore] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [active, setActive] = useState(0);
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    if (epoch) setActive(0);
    const load = async () => {
      const slug = await shop();
      const token = getAuthToken();
      if (member && token) {
        const data = await api(history, token, '/guest/history');
        if (!controller.signal.aborted) {
          setEnabled(data.enabled);
          setMore(data.more);
          setEntries(data.items.map((r) => ({ ...r, slug, token: `${token}.${r.buyer}` })));
        }
      } else if (!controller.signal.aborted) {
        setEntries(guestReceipts().filter((r) => r.slug === slug));
        if (host.orderCode) setMailShop(slug);
        else {
          const policy = await api(z.object({ enabled: z.boolean() }), '', '/auth/mail', {
            signal: controller.signal,
          });
          if (!controller.signal.aborted) setMailShop(policy.enabled ? slug : '');
        }
      }
    };
    void load().catch(() => {
      if (!controller.signal.aborted) toast.error(w.failed);
    });
    return () => {
      controller.abort();
    };
  }, [member, w.failed, epoch]);
  const refresh = () => {
    setActive(0);
    setEpoch((n) => n + 1);
  };
  const current = entries[active];
  if (member && !enabled && !entries.length) return null;
  return (
    <section data-guest-orders="" className="mb-6 space-y-4 min-w-0">
      <div className="paper-card rounded-2xl p-5 space-y-4">
        <h2 className="font-editorial font-semibold text-xl">{w.title}</h2>
        {member ? (
          enabled && (
            <form
              className="flex flex-wrap gap-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                try {
                  await api(
                    z.object({ ok: z.literal(true) }),
                    getAuthToken() ?? '',
                    '/guest/link',
                    post({ lang: locale, code: code.trim() || undefined })
                  );
                  toast.success(w.ok);
                  if (code) {
                    setCode('');
                    refresh();
                  }
                } catch {
                  toast.error(w.failed);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <input
                className="acct-input min-w-0 flex-1 basis-48"
                aria-label={w.code}
                placeholder={w.code}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="one-time-code"
              />
              <button type="submit" className={button} style={primary} disabled={busy}>
                {code ? w.link : w.send}
              </button>
            </form>
          )
        ) : (
          <>
            <p className="text-sm leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
              {w.explain}
            </p>
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                const form = e.currentTarget,
                  fields = new FormData(form);
                try {
                  const slug = await shop();
                  const email = String(fields.get('email')).trim().toLowerCase();
                  const { token } = await api(
                    z.object({ token: z.string() }),
                    '',
                    '/guest/recover',
                    post({
                      slug,
                      email,
                      id: String(fields.get('id')).trim(),
                      password: fields.get('password'),
                    })
                  );
                  const data = await api(receipt, token, '/guest/receipt');
                  saveGuestReceipt({
                    slug,
                    email,
                    token,
                    sku: data.sku,
                    requestId: data.requestId ?? undefined,
                  });
                  form.reset();
                  refresh();
                } catch {
                  toast.error(w.failed);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <input
                required
                name="email"
                type="email"
                className="acct-input min-w-0"
                aria-label={w.email}
                placeholder={w.email}
              />
              <input required name="id" className="acct-input min-w-0" aria-label={w.id} placeholder={w.id} />
              <input
                required
                name="password"
                minLength={8}
                maxLength={128}
                type="password"
                className="acct-input min-w-0"
                aria-label={w.password}
                placeholder={w.password}
              />
              <button disabled={busy} type="submit" className={button} style={primary}>
                {w.find}
              </button>
            </form>
            {mailShop && (
              <GuestMailbox
                key={mailShop}
                slug={mailShop}
                render={(entry) => <Receipt key={entry.token} entry={entry} />}
              />
            )}
          </>
        )}
      </div>
      {entries.length > 1 && (
        <select
          className="acct-input w-full"
          aria-label={w.id}
          value={active}
          onChange={(e) => setActive(Number(e.target.value))}
        >
          {entries.map((r, i) => (
            <option key={r.token} value={i}>
              {r.email} · {r.requestId ?? r.sku}
            </option>
          ))}
        </select>
      )}
      {member && more && entries.length > 0 && (
        <button
          type="button"
          className="acct-btn-secondary"
          disabled={busy}
          onClick={async () => {
            const token = getAuthToken(),
              last = entries.at(-1);
            if (!token || !last?.token.startsWith(`${token}.`)) return;
            setBusy(true);
            try {
              const data = await api(history, token, `/guest/history?before=${last.token.split('.')[1]}`);
              if (token !== getAuthToken()) return;
              setEntries((old) => [
                ...old,
                ...data.items.map((r) => ({ ...r, slug: last.slug, token: `${token}.${r.buyer}` })),
              ]);
              setMore(data.more);
            } catch {
              toast.error(w.failed);
            } finally {
              setBusy(false);
            }
          }}
        >
          {w.more}
        </button>
      )}
      {current && (
        <Receipt
          key={current.token}
          entry={current}
          forget={
            member
              ? undefined
              : async () => {
                  if (
                    await openConfirm({
                      title: w.forget,
                      description: w.warning,
                      detail: current.requestId,
                      confirmLabel: w.forget,
                    })
                  ) {
                    forgetGuestReceipt(current.token);
                    refresh();
                  }
                }
          }
        />
      )}
    </section>
  );
}
function Receipt({ entry, forget }: { entry: GuestReceipt; forget?: () => void }) {
  const w = useWords();
  const { token } = entry;
  const [data, setData] = useState<z.infer<typeof receipt>>();
  const { locale } = useI18n();
  const [intent, setIntent] = useState(entry.payment_intent);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [detail, setDetail] = useState('');
  const [asset, setAsset] = useState<z.infer<typeof item>>();
  const [message, setMessage] = useState('');
  const [thread, setThread] = useState<z.infer<typeof ticket>>();
  const [n, reload] = useState(0);
  const support = useRef<HTMLDetailsElement>(null);
  const row = data?.orders[0];
  const { formatMoneyFixed } = useDisplayCurrency();
  const held = data?.checkout;
  const amount = row?.cents ?? held?.cents;
  const pending = !row && !failure && held?.state === 'pending';
  const refresh = useCallback(() => reload((v) => v + 1), []);
  useEffect(() => {
    let live = true;
    const load = async () => {
      const result = await api(receipt, token, '/guest/receipt');
      if (!live) return;
      setData(result);
      if (result.checkout?.state !== 'pending') setIntent(undefined);
      if (result.orders[0]?.state !== 'claimed') {
        setDetail('');
        setAsset(undefined);
      }
      const id = result.requestId ?? entry.requestId;
      if (id && result.orders.length) updateCart(cartKey(result.slug, null), result.sku, 'paid', id);
      else if (id && (result.checkout?.state === 'cancelled' || result.checkout?.state === 'expired'))
        updateCart(cartKey(result.slug, null), result.sku, 'release', id);
      if (
        result.checkout?.state === 'pending' &&
        !result.orders.length &&
        id &&
        (n || !entry.payment_intent)
      ) {
        const held = await resumeCheckout(token, id);
        if (live) setIntent(held?.payment_intent);
      }
    };
    setFailure(false);
    void load().catch((error: unknown) => {
      if (!live) return;
      if (error instanceof Error && ['UNAUTHORIZED', 'FORBIDDEN'].includes(error.message)) {
        setData(undefined);
        setDetail('');
        setAsset(undefined);
        setIntent(undefined);
        setThread(undefined);
      }
      setFailure(true);
    });
    return () => {
      live = false;
    };
  }, [token, entry.requestId, entry.payment_intent, n]);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch {
      toast.error(w.failed);
    } finally {
      setBusy(false);
    }
  };
  const operation = useRef(crypto.randomUUID());
  const reveal = async () => {
    if (!row) return;
    if (row.kind === 'card') {
      const result = await api(z.object({ code: z.string() }), token, `/orders/${row.id}/card`);
      setDetail(result.code);
    } else {
      const result = await api(z.object({ items: z.array(item) }), token, '/assets');
      const found = result.items.find((r) => r.id === row.id);
      if (!found) throw new Error('NOT_FOUND');
      setAsset(found);
    }
  };
  return (
    <article className="paper-card rounded-2xl p-5 sm:p-6 space-y-4 [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48">
          <h3 className="font-semibold">{row?.title ?? held?.title ?? entry.email}</h3>
          <p className="text-xs break-all font-mono-num mt-1" style={{ color: 'var(--ink-secondary)' }}>
            {row?.id ?? held?.requestId ?? entry.requestId}
          </p>
        </div>
        {amount && <strong className="font-mono-num">{formatMoneyFixed(Number(amount) / 100)}</strong>}
      </header>
      {failure ? (
        <p role="alert">{w.failed}</p>
      ) : (
        <p className="text-sm">
          {row?.reviewPending && row.state === 'reserved'
            ? w.review
            : row
              ? row.state === 'refunded'
                ? journey(locale)('requested')
                : w[row.state]
              : held
                ? w[held.state]
                : data
                  ? w.unpaid
                  : '…'}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {pending && intent && (
          <GuestCashier
            autoOpen={intent === entry.payment_intent}
            token={token}
            initial={intent}
            onRefresh={refresh}
          />
        )}
        {pending && (
          <button
            type="button"
            className={button}
            disabled={busy}
            data-guest-action="cancel"
            onClick={() =>
              void run(async () => {
                if (
                  await openConfirm({
                    title: w.cancel,
                    description: w.cancelHint,
                    detail: held.title,
                    confirmLabel: w.cancel,
                  })
                ) {
                  await cancelPayment(token, held.requestId);
                  setIntent(undefined);
                  refresh();
                }
              })
            }
          >
            {w.cancel}
          </button>
        )}
        {row?.state === 'reserved' &&
          (['claim', 'refund'] as const)
            .filter((action) => action !== 'claim' || !row.reviewPending)
            .map((action) => (
              <button
                type="button"
                data-guest-action={action}
                key={action}
                className={button}
                style={action === 'claim' ? primary : undefined}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (
                      !(await openConfirm({
                        title: w[action],
                        description: orderActionLabels[locale][action === 'claim' ? 2 : 3],
                        detail: `${row.title} · ${formatMoneyFixed(Number(row.cents) / 100)}`,
                        confirmLabel: w[action],
                        tone: action === 'claim' ? 'accent' : 'danger',
                      }))
                    )
                      return;
                    await api(
                      z.object({ state: z.string() }),
                      token,
                      `/orders/${row.id}/${action}`,
                      post({})
                    );
                    refresh();
                  })
                }
              >
                {w[action]}
              </button>
            ))}
        {row?.state === 'claimed' && (
          <button
            type="button"
            disabled={busy}
            className={button}
            style={primary}
            onClick={() => void run(reveal)}
          >
            {w.reveal}
          </button>
        )}
        <button className={button} type="button" disabled={busy} onClick={refresh}>
          {w.refresh}
        </button>
      </div>
      {row?.state === 'claimed' && detail && (
        <pre
          className="rounded-xl p-4 whitespace-pre-wrap break-all"
          style={{ background: 'var(--bg-secondary)' }}
        >
          {detail}
        </pre>
      )}
      {row?.state === 'claimed' && asset && (
        <div className="space-y-3 text-sm">
          <p>
            {asset.guide || row.title} · {asset.state}
          </p>
          {!!asset.capacity && (
            <button
              className={button}
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const name = `accthub.license.${row.id}`;
                  const device = localStorage.getItem(name) ?? crypto.randomUUID();
                  localStorage.setItem(name, device);
                  const result = await api(
                    z.object({ active: z.boolean() }),
                    token,
                    `/assets/${row.id}/license`,
                    post({ action: 'activate', device, label: location.hostname.slice(0, 64) })
                  );
                  if (!result.active) throw new Error('INVALID');
                  toast.success(w.ok);
                })
              }
            >
              {w.activate}
            </button>
          )}
          {asset.digest && asset.filename && (
            <button
              className={button}
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (!asset.digest || !asset.filename) return;
                  const blob = await download(token, row.id, operation.current, asset.digest);
                  operation.current = crypto.randomUUID();
                  const a = document.createElement('a');
                  a.download = asset.filename;
                  a.href = URL.createObjectURL(blob);
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
                })
              }
            >
              {w.download} · {asset.filename}
            </button>
          )}
        </div>
      )}
      {(row?.state === 'refunded' || row?.state === 'revoked' || data?.checkout?.state === 'unallocated') &&
        (data?.requestId || entry.requestId) && (
          <div className="acct-commerce">
            <RefundQueue
              key={n}
              t={dictionary[locale]}
              session={token}
              lang={locale}
              checkout={data?.requestId ?? entry.requestId}
              readOnly
              showEmpty={row?.state !== 'revoked'}
              help={{
                label: w.contact,
                hint: w.issueHint,
                open: () => {
                  const target = support.current;
                  if (!target) return;
                  target.open = true;
                  target.querySelector('textarea')?.focus();
                },
              }}
            />
          </div>
        )}
      {row && <OrderProgress id={row.id} state={row.state} token={token} />}
      {(row || held?.state === 'unallocated') && (
        <details
          ref={support}
          className="border-t border-[var(--border-color)] pt-4"
          onToggle={(e) => {
            if (e.currentTarget.open)
              void run(async () => {
                const tickets = await api(z.object({ items: z.array(ticket) }), token, '/support/tickets');
                const latest = tickets.items[0];
                if (latest) setThread(await api(ticket, token, `/support/tickets/${latest.id}`));
              });
          }}
        >
          <summary className="cursor-pointer text-sm font-semibold">{w.support}</summary>
          {thread?.messages?.map((m) => (
            <p key={m.revision} className="text-sm mt-3 whitespace-pre-wrap">
              {m.body}
            </p>
          ))}
          <form
            className="mt-3 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const body = message.trim();
                const result =
                  thread && thread.action === 'message'
                    ? await api(
                        z.unknown(),
                        token,
                        `/support/tickets/${thread.id}`,
                        post({ revision: thread.revision, action: 'message', body })
                      )
                    : await api(
                        z.object({ id: z.coerce.number() }),
                        token,
                        '/support/tickets',
                        post({
                          topic: 'order_issue',
                          orderId: row?.id,
                          subject: row?.title.slice(0, 180) ?? [w.support, held?.requestId].join(' · '),
                          body,
                        })
                      );
                const id = z.object({ id: z.coerce.number() }).safeParse(result);
                setMessage('');
                toast.success(w.ok);
                const ref = id.success ? id.data.id : thread?.id;
                if (ref) setThread(await api(ticket, token, `/support/tickets/${ref}`));
              });
            }}
          >
            <textarea
              required
              maxLength={1500}
              className="acct-input w-full"
              aria-label={w.issue}
              placeholder={w.issue}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
            <button className={button} type="submit" disabled={!message.trim() || busy}>
              {w.support}
            </button>
          </form>
        </details>
      )}
      {forget && (
        <button type="button" className="text-xs underline cursor-pointer" onClick={forget}>
          {w.forget}
        </button>
      )}
    </article>
  );
}
