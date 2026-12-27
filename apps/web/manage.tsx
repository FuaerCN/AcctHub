import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, Notice, type Props, post, type Text } from './fields';
import { Coupons } from './orders';
import { api, issue } from './shop';

const code = z.object({ code: z.string() });
const item = z.object({
  sku: z.uuid(),
  title: z.string(),
  kind: z.enum(['license', 'card']),
  price: z.string(),
  cost: z.string(),
  available: z.number(),
  version: z.number(),
});
type Product = z.infer<typeof item>;

function Secret({ value, t, id }: { value: string; t: Text; id?: string }) {
  const [status, setStatus] = useState<'copyCode' | 'manual' | 'copied'>('copyCode');
  return (
    <div className="secret">
      <code id={id}>{value}</code>
      <button
        className="plain"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setStatus('copied');
          } catch {
            setStatus('manual');
          }
        }}
      >
        {t[status]}
      </button>
    </div>
  );
}
export function Card({ session, t, id }: Props & { id: string }) {
  const show = useMutation({ mutationFn: () => api(code, session, `/orders/${id}/card`) });
  return (
    <div>
      {show.data && <Secret t={t} value={show.data.code} />}
      {show.error && <p role="alert">{t[issue(show.error)]}</p>}
      <button
        type="button"
        disabled={show.isPending}
        onClick={() => (show.data ? show.reset() : show.mutate())}
      >
        {show.data ? t.hide : t.reveal}
      </button>
    </div>
  );
}

export function Redeem({ session, t }: Props) {
  const client = useQueryClient();
  const redeem = useMutation({
    mutationFn: (data: FormData) =>
      api(
        z.object({ cents: z.string() }),
        session,
        '/redeem',
        post({ code: String(data.get('code')).trim() })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['store'] }),
  });
  return (
    <form
      id="redeem-form"
      className="inline"
      onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        redeem.mutate(new FormData(form), { onSuccess: () => form.reset() });
      }}
    >
      <input name="code" required autoComplete="off" placeholder={t.voucher} aria-label={t.voucher} />
      <button type="submit" disabled={redeem.isPending}>
        {t.redeem}
      </button>
      {redeem.data && <span role="status">+¥{formatCny(BigInt(redeem.data.cents))}</span>}
      {redeem.error && <span role="alert">{t[issue(redeem.error)]}</span>}
    </form>
  );
}

function Voucher({ session, t }: Props) {
  const generate = useMutation({
    mutationFn: (form: FormData) => api(code, session, '/vouchers', post({ cents: amount(form) })),
  });
  return (
    <article>
      <h3>{t.generate}</h3>
      <form
        id="voucher-form"
        onSubmit={(e) => {
          e.preventDefault();
          generate.mutate(new FormData(e.currentTarget));
        }}
      >
        <Amount label={t.amount} />
        <button type="submit" disabled={generate.isPending || Boolean(generate.data)}>
          {t.generate}
        </button>
      </form>
      {generate.error && <p role="alert">{t[issue(generate.error)]}</p>}
      {generate.data && (
        <>
          <p>{t.keep}</p>
          <Secret id="voucher-code" t={t} value={generate.data.code} />
          <button type="button" onClick={() => generate.reset()}>
            {t.hide}
          </button>
        </>
      )}
    </article>
  );
}

function codes(form: FormData) {
  const list = String(form.get('codes'))
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length || list.length !== new Set(list).size) throw new Error('INVALID');
  return list;
}
function Cards({ t }: { t: Text }) {
  return (
    <label>
      {t.codes}
      <textarea name="codes" rows={4} required autoComplete="off" />
    </label>
  );
}
function ProductForm({ session, t, product, close }: Props & { product?: Product; close: () => void }) {
  const [kind, setKind] = useState(product?.kind ?? 'license');
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (f: FormData) => {
      const list = kind === 'card' && !product ? codes(f) : undefined;
      const body = {
        title: String(f.get('title')).trim(),
        cost: amount(f, 'cost'),
        price: amount(f, 'price'),
        available: list?.length ?? Number(f.get('available')),
        version: product?.version,
        published: product ? undefined : !f.has('draft'),
        codes: list,
      };
      return api(z.unknown(), session, product ? `/offers/${product.sku}` : '/offers', {
        ...post(body),
        method: product ? 'PATCH' : 'POST',
      });
    },
    onError: () => client.invalidateQueries({ queryKey: ['manage'] }),
    onSuccess: async () => {
      await client.invalidateQueries();
      close();
    },
  });
  return (
    <article>
      <h3>{product ? t.edit : t.create}</h3>
      <form
        id="offer-form"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          save.mutate(new FormData(form), {
            onSuccess: () => {
              form.reset();
              setKind('license');
            },
          });
        }}
      >
        <label>
          {t.title}
          <input required name="title" maxLength={160} defaultValue={product?.title} />
        </label>
        <div className="pair">
          <Amount label={t.price} name="price" value={product && formatCny(BigInt(product.price))} />
          <Amount label={t.cost} name="cost" value={product ? formatCny(BigInt(product.cost)) : '0.00'} />
        </div>
        <label>
          {t.kind}
          <select
            name="kind"
            disabled={Boolean(product)}
            value={kind}
            onChange={(e) => setKind(e.target.value === 'card' ? 'card' : 'license')}
          >
            <option value="license">{t.license}</option>
            <option value="card">{t.card}</option>
          </select>
        </label>
        {kind === 'card' && !product ? (
          <Cards t={t} />
        ) : (
          <label>
            {t.stock}
            <input
              name="available"
              type="number"
              required
              min={0}
              readOnly={kind === 'card'}
              defaultValue={product?.available}
            />
          </label>
        )}
        {!product && (
          <label>
            <input style={{ width: 'auto', marginRight: 8 }} type="checkbox" name="draft" />
            {t.draft}
          </label>
        )}
        <Notice t={t} result={save} />
        <div className="buttons">
          {product && (
            <button type="button" className="plain" onClick={close}>
              {t.cancel}
            </button>
          )}
          <button type="submit" disabled={save.isPending}>
            {product ? t.save : t.create}
          </button>
        </div>
      </form>
    </article>
  );
}

function Append({ session, t, sku }: Props & { sku: string }) {
  const client = useQueryClient();
  const add = useMutation({
    mutationFn: (form: FormData) =>
      api(z.unknown(), session, `/offers/${sku}/cards`, post({ codes: codes(form) })),
    onSuccess: () => client.invalidateQueries(),
  });
  return (
    <details>
      <summary>{t.addCards}</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          add.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <Cards t={t} />
        <Notice result={add} t={t} />
        <button disabled={add.isPending} type="submit">
          {t.addCards}
        </button>
      </form>
    </details>
  );
}

export function Manage({ session, t }: Props) {
  const [product, select] = useState<Product>();
  const list = useQuery({
    queryKey: ['manage'],
    queryFn: ({ signal }) => api(z.object({ offers: z.array(item) }), session, '/manage', { signal }),
  });
  return (
    <main>
      <h1>{t.manage}</h1>
      <div className="grid start">
        <ProductForm
          key={product ? `${product.sku}:${product.version}` : 'add'}
          product={product}
          session={session}
          t={t}
          close={() => select(undefined)}
        />
        <Voucher session={session} t={t} />
        <Coupons session={session} t={t} />
      </div>
      <h2>{t.offers}</h2>
      {list.error ? (
        <p role="alert">{t[issue(list.error)]}</p>
      ) : (
        list.data?.offers.map((row) => (
          <article className="order" key={row.sku}>
            <div className="between">
              <div>
                <b>{row.title}</b>
                <small>
                  {t[row.kind]} · ¥{formatCny(BigInt(row.price))} · {t.stock} {row.available}
                </small>
              </div>
              <button
                type="button"
                className="plain"
                onClick={() => {
                  select(row);
                  window.scrollTo(0, 0);
                }}
              >
                {t.edit}
              </button>
            </div>
            {row.kind === 'card' && <Append t={t} session={session} sku={row.sku} />}
          </article>
        ))
      )}
    </main>
  );
}
