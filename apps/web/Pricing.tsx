import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { type FormAnswers, formDefinition } from '../../packages/contracts/forms.ts';
import { formatCny, parseCny } from '../../packages/money';
import { askDecision } from './decision';
import { type FormHandle, InlineForm } from './Forms';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const modes = ['flash', 'bulk', 'secret', 'pick', 'ordinary'] as const;
const sale = z.object({
  form: formDefinition.nullable(),
  id: z.uuid(),
  sku: z.uuid(),
  title: z.string(),
  mode: z.enum(modes),
  price: z.string(),
  available: z.number(),
  starts: z.string().nullable(),
  ends: z.string().nullable(),
  flashPrice: z.string().nullable(),
  remaining: z.number().nullable(),
  bought: z.boolean(),
  tiers: z.array(z.object({ quantity: z.number(), price: z.string() })).nullable(),
  premiums: z.record(z.string(), z.object({ label: z.string(), extra: z.string() })),
  choices: z.array(z.string()).nullable(),
});
const active = z.object({ items: z.array(sale) });
type Sale = z.infer<typeof sale>;
type Page = Props & { lang: string };
const manage = z.object({
  offers: z.array(z.object({ sku: z.uuid(), title: z.string(), version: z.number() })),
});
function premiums(input: string) {
  const values: Record<string, { label: string; extra: string }> = {};
  for (const line of input.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [id, amount, ...label] = line.trim().split(/\s+/);
    if (!/^[1-9]\d*$/.test(id) || values[id] || !label.length) throw new Error('INVALID');
    values[id] = { label: label.join(' '), extra: String(parseCny(amount)) };
  }
  return values;
}
function tiers(input: string) {
  try {
    return input
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [quantity, price, ...rest] = line.trim().split(/\s+/);
        if (rest.length) throw new Error('INVALID');
        return { quantity: Number(quantity), price: String(parseCny(price)) };
      });
  } catch {
    throw new Error('INVALID');
  }
}

function Setup({ session, t, rows }: Props & { rows: Sale[] }) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['pricing-admin'],
    queryFn: ({ signal }) => api(manage, session, '/manage', { signal }),
  });
  const [mode, setMode] = useState('flash');
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const sku = form.get('sku');
      const version = list.data?.offers.find((row) => row.sku === sku)?.version;
      const options =
        mode === 'pick'
          ? { premiums: premiums(String(form.get('premiums'))) }
          : mode === 'bulk'
            ? { tiers: tiers(String(form.get('tiers'))) }
            : mode === 'flash'
              ? {
                  starts: new Date(String(form.get('starts'))).toISOString(),
                  ends: new Date(String(form.get('ends'))).toISOString(),
                  quota: Number(form.get('quota')),
                  price: amount(form, 'price'),
                }
              : {};
      return api(
        z.object({ pass: z.string().optional() }),
        session,
        '/pricing',
        post({ mode, sku, version, ...options })
      );
    },
    onSettled: () => client.invalidateQueries(),
  });
  return (
    <article>
      <p>{t.pricingHint}</p>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      <form
        id="pricing-form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(new FormData(e.currentTarget));
        }}
      >
        <label>
          {t.offers}
          <select name="sku" defaultValue="" required>
            <option value="" disabled>
              {t.offers}
            </option>
            {list.data?.offers.map((row) => {
              const rule = rows.find((x) => x.sku === row.sku);
              return (
                <option key={row.sku} value={row.sku}>
                  {row.title} {rule ? t[rule.mode] : ''}
                </option>
              );
            })}
          </select>
        </label>
        <label>
          {t.pricingTitle}
          <select name="mode" value={mode} onChange={(e) => setMode(e.target.value)}>
            {modes.map((key) => (
              <option key={key} value={key}>
                {t[key]}
              </option>
            ))}
          </select>
        </label>
        {mode === 'flash' && (
          <>
            <div className="pair">
              <label>
                {t.flashStart}
                <input required type="datetime-local" name="starts" />
              </label>
              <label>
                {t.deadline}
                <input required type="datetime-local" name="ends" />
              </label>
            </div>
            <div className="pair">
              <Amount label={t.price} name="price" />
              <label>
                {t.quota}
                <input name="quota" type="number" min="1" required />
              </label>
            </div>
          </>
        )}
        {mode === 'pick' && (
          <label>
            {t.premiums}
            <textarea name="premiums" rows={3} placeholder="123 2.50 VIP" />
          </label>
        )}
        {mode === 'bulk' && (
          <label>
            {t.tiers}
            <textarea name="tiers" required rows={4} placeholder={'2 9.00\n5 8.00'} />
          </label>
        )}
        <Notice t={t} result={save} />
        <button type="submit" disabled={save.isPending || Boolean(save.data?.pass)}>
          {t.save}
        </button>
      </form>
      {save.data?.pass && (
        <>
          <label>
            {t.keep}
            <input value={save.data.pass} readOnly onFocus={(e) => e.target.select()} />
          </label>
          <button type="button" onClick={() => save.reset()}>
            {t.hide}
          </button>
        </>
      )}
    </article>
  );
}

type Input = {
  quantity: number;
  rule: string;
  expectedCents: string;
  requestId: string;
  selection?: string;
  pass?: string;
};
function Offer({ session, t, lang, row, pass }: Page & { row: Sale; pass?: string }) {
  const client = useQueryClient();
  const details = useRef<FormHandle>(null);
  const answers = useRef<FormAnswers | undefined>(undefined);
  const [sequence, setSequence] = useState(0);
  const [quantity, setQuantity] = useState(1);
  const [selection, setSelection] = useState('');
  const [pending, setPending] = useState<Input>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!row.starts || !row.ends) return;
    const next = [Date.parse(row.starts), Date.parse(row.ends)].find((at) => at > now);
    if (!next) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(86400000, Math.max(1, next - Date.now())));
    return () => clearTimeout(timer);
  }, [row.starts, row.ends, now]);
  const unit = row.flashPrice ?? row.tiers?.filter((r) => quantity >= r.quantity).at(-1)?.price ?? row.price;
  const total = BigInt(unit) * BigInt(quantity) + BigInt(row.premiums[selection]?.extra ?? '0');
  const purchase = useMutation({
    mutationFn: (input: Input) =>
      api(
        z.object({ orders: z.array(z.uuid()), total: z.string() }),
        session,
        '/pricing/checkout',
        post({ ...input, form: answers.current })
      ),
    onSettled: (_, error) => {
      if (!error || issue(error) !== 'INTERNAL') {
        setPending(undefined);
        answers.current = undefined;
      }
      if (!error) setSequence((n) => n + 1);
      return Promise.all(
        ['orders', 'pricing', 'store'].map((key) => client.invalidateQueries({ queryKey: [key] }))
      );
    },
  });
  const locked = Boolean(pending) || purchase.isPending;
  const unavailable =
    quantity > row.available ||
    quantity < 1 ||
    row.remaining === 0 ||
    (row.mode === 'flash' &&
      (row.bought ||
        !row.starts ||
        !row.ends ||
        now < Date.parse(row.starts) ||
        now >= Date.parse(row.ends))) ||
    (row.mode === 'pick' && !row.choices?.includes(selection));
  async function submit() {
    const form = details.current?.capture();
    if (form === false || (row.form && !form)) return;
    if (!(await askDecision(`${row.title} × ${quantity} · ¥${formatCny(total)}\n${t.directNote}`))) return;
    const input = {
      quantity,
      rule: row.id,
      pass,
      requestId: crypto.randomUUID(),
      expectedCents: String(total),
      selection: selection || undefined,
    };
    answers.current = form;
    setPending(input);
    purchase.mutate(input);
  }
  return (
    <article className="order">
      <small>
        {t[row.mode]} · {t.stock}{' '}
        {row.remaining === null ? row.available : Math.min(row.available, row.remaining)}
      </small>
      <h3>{row.title}</h3>
      {row.starts && row.ends && (
        <p>
          {new Date(row.starts).toLocaleString(lang)} – {new Date(row.ends).toLocaleString(lang)} · {t.quota}
        </p>
      )}
      {row.tiers && (
        <>
          <small>{row.tiers.map((r) => `${r.quantity}+ × ¥${formatCny(BigInt(r.price))}`).join(' · ')}</small>
          <label>
            {t.quantity}
            <select
              style={{ marginInline: 8 }}
              disabled={locked}
              value={quantity}
              onChange={(e) => setQuantity(Number(e.target.value))}
            >
              {Array.from({ length: Math.min(20, row.available) }, (_, i) => (
                <option key={i + 1}>{i + 1}</option>
              ))}
            </select>
          </label>
        </>
      )}
      {row.choices && (
        <label>
          {t.pick}
          <select
            style={{ marginInline: 8 }}
            disabled={locked}
            value={selection}
            onChange={(e) => setSelection(e.target.value)}
          >
            <option value="">{t.pick}</option>
            {row.choices.map((n) => (
              <option key={n} value={n}>
                #{n}{' '}
                {row.premiums[n] && `${row.premiums[n].label} +¥${formatCny(BigInt(row.premiums[n].extra))}`}
              </option>
            ))}
          </select>
        </label>
      )}
      {row.form && (
        <fieldset disabled={locked}>
          <InlineForm
            key={sequence}
            ref={details}
            config={row.form}
            t={t}
            lang={lang}
            shared={quantity > 1}
          />
        </fieldset>
      )}
      <div className="between">
        <b>
          {t.totalDue} ¥{formatCny(pending ? BigInt(pending.expectedCents) : total)}
        </b>
        <button
          type="button"
          disabled={purchase.isPending || (!pending && unavailable)}
          onClick={() => (pending ? purchase.mutate(pending) : submit())}
        >
          {purchase.isPending ? t.busy : pending ? t.retry : t.directBuy}
        </button>
      </div>
      {purchase.error && <p role="alert">{pending ? t.unknown : t[issue(purchase.error)]}</p>}
      {purchase.data && (
        <p role="status">
          {t.claimed} · {purchase.data.orders.length}
        </p>
      )}
    </article>
  );
}

export function Pricing({ session, t, lang, admin }: Page & { admin: boolean }) {
  const list = useQuery({
    queryKey: ['pricing'],
    queryFn: ({ signal }) => api(active, session, '/pricing', { signal }),
  });
  const unlock = useMutation({
    mutationFn: (pass: string) => api(active, session, '/pricing/unlock', post({ pass })),
  });
  const items = list.data?.items ?? [];
  return (
    <section>
      <h2>{t.pricingTitle}</h2>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {admin ? (
        <Setup t={t} session={session} rows={items} />
      ) : (
        <>
          <details>
            <summary>{t.unlock}</summary>
            <form
              className="inline"
              onSubmit={(e) => {
                e.preventDefault();
                unlock.mutate(String(new FormData(e.currentTarget).get('pass')).trim());
              }}
            >
              <input
                type="password"
                name="pass"
                required
                autoComplete="off"
                aria-label={t.passcode}
                placeholder={t.passcode}
              />
              <button type="submit" disabled={unlock.isPending}>
                {t.unlock}
              </button>
            </form>
            {unlock.error && <p role="alert">{t[issue(unlock.error)]}</p>}
            {unlock.data?.items.map((row) => (
              <Offer key={row.id} t={t} lang={lang} session={session} row={row} pass={unlock.variables} />
            ))}
          </details>
          {items.map((row) => (
            <Offer key={row.id} t={t} lang={lang} session={session} row={row} />
          ))}
        </>
      )}
    </section>
  );
}
