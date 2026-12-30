import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { order } from '../../../../../packages/contracts/store';
import { Delivery, delivery } from '../../../Delivery';
import { journey } from '../../../JourneyText';
import { Card } from '../../../manage';
import { RefundQueue } from '../../../RefundQueue';
import { api, issue } from '../../../shop';
import { session } from '../api/orders.api';
import { useI18n } from '../i18n';
import { useDisplayCurrency } from '../lib/currency';
import { dictionary } from './commerce-copy';
import { PartialRefunds } from './PartialRefunds';
import './commerce-tools.css';

const detail = order.extend({
  requestId: z.uuid(),
  delivery,
  compensation: z.string().nullable(),
  reservedAt: z.string().nullish(),
  receivedAt: z.string().nullish(),
  reviewAt: z.string().nullish(),
  approvedAt: z.string().nullish(),
  serviceHistory: z
    .array(z.object({ at: z.string(), action: z.enum(['message', 'replace', 'close']), staff: z.boolean() }))
    .nullish(),
});
type Input = { id: string; state: string; token?: string; expanded?: boolean };
function History({ id, state, token }: Input) {
  const { locale: lang } = useI18n();
  const { formatMoneyFixed } = useDisplayCurrency();
  const t = dictionary[lang],
    w = journey(lang);
  const actor = token ?? session();
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['progress', id, state],
    queryFn: ({ signal }) => api(detail, actor, `/orders/${id}`, { signal }),
    gcTime: 0,
    retry: false,
  });
  const o = q.data;
  const events: { label: string; at: string }[] = [];
  function add(at: string | null | undefined, label: string) {
    if (at) events.push({ at, label });
  }
  if (o) {
    add(o.reservedAt, w('awaiting'));
    add(o.receivedAt, w('received'));
    add(o.createdAt, w('paid'));
    add(o.reviewAt, t.reviewLabel);
    add(o.approvedAt, w('passed'));
    add(o.finishedAt, o.state === 'refunded' && o.external ? w('requested') : t[o.state]);
    for (const e of o.serviceHistory ?? [])
      add(e.at, `${e.staff ? w('staff') : w('buyer')} · ${w(e.action)}`);
    events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  return (
    <div className="acct-commerce" data-order-progress={id}>
      <button
        type="button"
        disabled={q.isFetching}
        onClick={async () => {
          await q.refetch();
          await client.invalidateQueries({ queryKey: ['partial-refunds', id] });
        }}
      >
        {q.isFetching ? t.busy : t.refresh}
      </button>
      {q.error ? (
        <p role="alert">{t[issue(q.error)]}</p>
      ) : (
        o && (
          <>
            <ol className="border-l border-[var(--border-color)] pl-4 my-3">
              {events.map((e) => (
                <li className="flex flex-wrap gap-x-4 py-1" key={e.at + e.label}>
                  <time dateTime={e.at} className="text-[var(--ink-secondary)]">
                    {new Date(e.at).toLocaleString(lang)}
                  </time>
                  {e.label}
                </li>
              ))}
            </ol>
            {o.compensation && (
              <p>
                {w('compensation')} · {formatMoneyFixed(Number(o.compensation) / 100)}
              </p>
            )}
            {(o.state === 'claimed' || o.state === 'revoked') && <PartialRefunds id={id} token={actor} />}
            <Delivery info={o.delivery} lang={lang} />
            {!token && o.state === 'claimed' && o.kind === 'card' && <Card id={id} session={actor} t={t} />}
            {!token && o.external && (
              <RefundQueue sale={o} checkout={o.requestId} session={actor} t={t} lang={lang} />
            )}
          </>
        )
      )}
    </div>
  );
}
export function OrderProgress(props: Input) {
  const { locale } = useI18n();
  const [open, set] = useState(!!props.expanded);
  const [client] = useState(() => new QueryClient());
  return (
    <details open={open} className="w-full text-sm py-3" onToggle={(e) => set(e.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-[var(--accent)]">
        {journey(locale)('detail')}
      </summary>
      {open && (
        <QueryClientProvider client={client}>
          <History {...props} />
        </QueryClientProvider>
      )}
    </details>
  );
}
