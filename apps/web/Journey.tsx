import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { order } from '../../packages/contracts/store';
import { formatCny } from '../../packages/money';
import { Delivery, delivery } from './Delivery';
import type { Props } from './fields';
import { journey } from './JourneyText';
import { Card } from './manage';
import type { Action } from './order-intent';
import { RefundQueue, service } from './RefundQueue';
import { api, issue } from './shop';

type Context = Props & { lang: string };
const money = (c: string | bigint) => `¥${formatCny(BigInt(c))}`;
const detail = order.extend({
  requestId: z.uuid(),
  delivery,
  compensation: z.string().nullable(),
  service: z
    .object({ at: z.string(), action: z.enum(['message', 'close', 'replace']), staff: z.boolean() })
    .nullable(),
});
const results = z.object({
  more: z.boolean(),
  items: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      created: z.string(),
      price: z.string(),
      promo: z.string(),
      state: z.enum(['pending', 'expired', 'cancelled', 'paid']),
      orderId: z.uuid().nullable(),
      payments: z.array(
        z.object({
          id: z.uuid(),
          provider: z.string(),
          method: z.string(),
          state: z.enum(['pending', 'applied', 'unallocated']),
          cents: z.string(),
          at: z.string().nullable(),
        })
      ),
    })
  ),
});
export function Payments({
  session,
  t,
  lang,
  target,
  clear,
  show,
}: { target: string; clear: () => void; show: (id: string) => void } & Context) {
  const w = journey(lang);
  const [page, move] = useState(0);
  const [refund, inspectRefund] = useState('');
  const [open, toggle] = useState(!!target);
  const box = useRef<HTMLDetailsElement>(null);
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ['results', target, page],
    enabled: open,
    queryFn: ({ signal }) =>
      api(results, session, `/checkout/results?${target ? `id=${target}` : `page=${page}`}`, { signal }),
    retry: false,
    refetchInterval:
      import.meta.env.MODE === 'demo'
        ? false
        : (q) => (open && q.state.data?.items.some((row) => row.state === 'pending') ? 15000 : false),
  });
  useEffect(() => {
    if (target) {
      toggle(true);
      box.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [target]);
  return (
    <details
      id="payment-results"
      ref={box}
      open={open}
      onToggle={(e) => toggle(e.currentTarget.open)}
      style={{ overflowWrap: 'anywhere' }}
    >
      <summary>{w('result')}</summary>
      {open && (
        <>
          <div className="buttons">
            <button type="button" className="plain" onClick={() => refetch()} disabled={isFetching}>
              {error ? t.retry : t.refresh}
            </button>
            {target && (
              <button type="button" onClick={clear}>
                {w('all')}
              </button>
            )}
          </div>
          {error ? (
            <p role="alert">{t[issue(error)]}</p>
          ) : !data ? (
            <p>{t.busy}</p>
          ) : !data.items.length ? (
            <p>{w('empty')}</p>
          ) : (
            data.items.map((row) => {
              const received = row.payments.reduce((n, p) => (p.at ? n + BigInt(p.cents) : n), 0n);
              return (
                <article key={row.id}>
                  <b>
                    {row.title} · {money(BigInt(row.price) - BigInt(row.promo))} ·{' '}
                    {w(row.state === 'pending' && !row.payments.length ? 'awaiting' : row.state)}
                  </b>
                  <small>
                    {new Date(row.created).toLocaleString(lang)} · {row.id}
                  </small>
                  {row.payments.length > 0 && (
                    <p>
                      {t.onlinePay} · {received ? w('received') : w('unpaid')} {money(received)}
                    </p>
                  )}
                  {row.payments
                    .filter((p) => p.at || row.state === 'pending')
                    .map((p) => (
                      <small key={p.id}>
                        {p.provider.toUpperCase()} {p.method} · {money(p.cents)} · {w(p.state)}{' '}
                        {p.at && new Date(p.at).toLocaleString(lang)}
                      </small>
                    ))}
                  {row.orderId && (
                    <button type="button" onClick={() => row.orderId && show(row.orderId)}>
                      {w('detail')} · {row.orderId.slice(-8)}
                    </button>
                  )}
                  {row.state === 'pending' && (
                    <button
                      type="button"
                      onClick={() => document.getElementById('funding')?.scrollIntoView({ block: 'center' })}
                    >
                      {w('funding')}
                    </button>
                  )}
                  {row.payments.some((p) => p.state === 'unallocated') &&
                    (target === row.id || refund === row.id ? (
                      <RefundQueue checkout={row.id} session={session} t={t} lang={lang} />
                    ) : (
                      <button type="button" onClick={() => inspectRefund(row.id)}>
                        {service(lang).title}
                      </button>
                    ))}
                </article>
              );
            })
          )}
          {page > 0 && (
            <button type="button" onClick={() => move(page - 1)}>
              {t.previous}
            </button>
          )}
          {data?.more && (
            <button type="button" onClick={() => move(page + 1)}>
              {t.next}
            </button>
          )}
        </>
      )}
    </details>
  );
}
export function OrderDialog({
  session,
  t,
  lang,
  id,
  close,
  onSupport,
  ask,
  blocked,
}: Context & {
  id: string;
  close: () => void;
  onSupport: (id: string) => void;
  ask: (cmd: Action) => void;
  blocked: boolean;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const w = journey(lang);
  useEffect(() => {
    modal.current?.showModal();
  }, []);
  const {
    data: o,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['orders', 'detail', id],
    retry: false,
    queryFn: ({ signal }) => api(detail, session, `/orders/${id}`, { signal }),
  });
  function done() {
    modal.current?.close();
  }
  return (
    <dialog
      ref={modal}
      id="order-detail"
      aria-labelledby="detail-heading"
      onClose={close}
      style={{ overflowWrap: 'anywhere' }}
    >
      <h2 id="detail-heading">
        {w('detail')} · {o?.title}
      </h2>
      <code>{id}</code>
      {error ? (
        <p role="alert">{t[issue(error)]}</p>
      ) : !o ? (
        <p>{t.busy}</p>
      ) : (
        <>
          <p>
            <b>{t[o.state]}</b> · {o.createdAt && new Date(o.createdAt).toLocaleString(lang)}{' '}
            {o.finishedAt && <>→ {new Date(o.finishedAt).toLocaleString(lang)}</>}
          </p>
          <b>
            {w('payment')} · {money(o.price)}
          </b>
          <p>
            {t.wallet} {money(BigInt(o.price) - BigInt(o.promoCents ?? 0) - BigInt(o.external?.cents ?? 0))}
            {o.external && (
              <>
                {' '}
                · {o.external.provider.toUpperCase()} {money(o.external.cents)}
              </>
            )}
            {Number(o.promoCents) > 0 && (
              <>
                {' '}
                · {t.promo} {money(o.promoCents ?? '0')}
              </>
            )}
          </p>
          <Delivery info={o.delivery} lang={lang} />
          {o.service && (
            <p>
              {t.support} · {w(o.service.action)} · {new Date(o.service.at).toLocaleString(lang)}
            </p>
          )}
          {o.compensation && (
            <p>
              {w('compensation')} · {money(o.compensation)}
            </p>
          )}
          {o.state === 'forming' && <p>{t.groupHint}</p>}
          {o.state === 'reserved' && (
            <>
              {o.reviewPending ? (
                <p>{t.REVIEW_REQUIRED}</p>
              ) : (
                <button
                  type="button"
                  disabled={blocked}
                  onClick={() => {
                    done();
                    ask({ kind: 'claim', item: o });
                  }}
                >
                  {o.kind === 'card' ? t.claimCard : t.claim}
                </button>
              )}
              {!o.group_id && (
                <button
                  className="plain"
                  type="button"
                  disabled={blocked}
                  onClick={() => {
                    done();
                    ask({ kind: 'refund', item: o });
                  }}
                >
                  {t.refund}
                </button>
              )}
            </>
          )}
          {o.state === 'claimed' && (
            <>
              {o.kind === 'card' ? (
                <Card session={session} id={id} t={t} />
              ) : (
                <p>
                  {t.license} · {id}
                </p>
              )}
              <button
                type="button"
                onClick={() => {
                  done();
                  onSupport(id);
                }}
              >
                {t.support}
              </button>
            </>
          )}
          {['refunded', 'revoked'].includes(o.state) && (
            <>
              <p>
                {t.refunded} · {money(o.price)}
                {o.external && <> · {t.routeNote}</>}
              </p>
              {o.external && <RefundQueue checkout={o.requestId} session={session} t={t} lang={lang} />}
            </>
          )}
        </>
      )}
      <div className="buttons">
        <button type="button" disabled={isFetching} onClick={() => refetch()}>
          {error ? t.retry : t.refresh}
        </button>
        <button type="button" className="plain" onClick={done}>
          {t.hide}
        </button>
      </div>
    </dialog>
  );
}
