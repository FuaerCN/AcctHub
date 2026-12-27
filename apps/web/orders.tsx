import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { type Order, order } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

export function History({ t, session, children }: Props & { children: (row: Order) => ReactNode }) {
  const [filter, setFilter] = useState({ q: '', page: 1 });
  const query = useQuery({
    queryKey: ['orders', filter],
    queryFn: ({ signal }) =>
      api(
        z.object({ orders: z.array(order), more: z.boolean() }),
        session,
        `/orders?q=${encodeURIComponent(filter.q)}&page=${filter.page}`,
        { signal }
      ),
  });
  const { data } = query;
  return (
    <>
      <form
        id="order-search"
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          setFilter({ q: String(new FormData(e.currentTarget).get('q')).trim(), page: 1 });
        }}
      >
        <input name="q" type="search" placeholder={t.orderSearch} aria-label={t.orderSearch} maxLength={80} />
        <button type="submit">{t.search}</button>
      </form>
      {query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : data.orders.length ? (
        data.orders.map(children)
      ) : (
        <small>{t.empty}</small>
      )}
      {(filter.page > 1 || data?.more) && (
        <div className="buttons">
          <button
            type="button"
            className="plain"
            disabled={filter.page <= 1}
            onClick={() => setFilter({ ...filter, page: filter.page - 1 })}
          >
            {t.previous}
          </button>
          <span>{filter.page}</span>
          <button
            type="button"
            className="plain"
            disabled={!data?.more}
            onClick={() => setFilter({ ...filter, page: filter.page + 1 })}
          >
            {t.next}
          </button>
        </div>
      )}
    </>
  );
}

const coupon = z.object({ code: z.string(), cents: z.string(), remaining: z.number(), expires: z.string() });
export function Coupons({ t, session }: Props) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['coupons'],
    queryFn: ({ signal }) => api(z.object({ items: z.array(coupon) }), session, '/coupons', { signal }),
  });
  const create = useMutation({
    mutationFn: (data: FormData) =>
      api(
        z.unknown(),
        session,
        '/coupons',
        post({
          code: data.get('code'),
          cents: amount(data),
          days: Number(data.get('days')),
          limit: Number(data.get('limit')),
        })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['coupons'] }),
  });
  return (
    <article>
      <h3>{t.issueCoupon}</h3>
      <form
        id="coupon-form"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          create.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <label>
          {t.coupon}
          <input name="code" required pattern="[A-Za-z0-9\-]{4,32}" placeholder="SAVE10" />
        </label>
        <Amount label={t.discount} />
        <div className="pair">
          <label>
            {t.uses}
            <input type="number" min={1} max={100000} required name="limit" defaultValue={10} />
          </label>
          <label>
            {t.valid}
            <input type="number" min={1} max={365} required name="days" defaultValue={30} />
          </label>
        </div>
        <Notice t={t} result={create} />
        <button type="submit" disabled={create.isPending}>
          {t.issueCoupon}
        </button>
      </form>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {list.data?.items.map((item) => (
        <div className="coupon" key={item.code}>
          <b>
            {item.code} · ¥{formatCny(BigInt(item.cents))}
          </b>
          <small>
            {t.uses} · {item.remaining}
          </small>
          <small>
            {t.expires} · {new Date(item.expires).toLocaleString(document.documentElement.lang)}
          </small>
        </div>
      ))}
    </article>
  );
}
