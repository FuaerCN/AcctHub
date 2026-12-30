import { type ReactNode, useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../../shop';
import type { GuestReceipt } from '../api/guest-checkout';
import { host } from '../host';
import { useI18n } from '../i18n';
import { words } from './guest-words';

const recoveryPage = z.object({
  access: z.uuid(),
  seconds: z.number().int().positive(),
  items: z.array(z.object({ buyer: z.uuid(), sku: z.uuid(), requestId: z.uuid() })),
  more: z.boolean(),
});
const ok = z.object({ ok: z.literal(true) });
const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) });
const path = '/guest/mailbox';
type Lookup = z.infer<typeof recoveryPage> & { email: string; expires: number };

export function GuestMailbox({ slug, render }: { slug: string; render: (entry: GuestReceipt) => ReactNode }) {
  const { locale } = useI18n(),
    w = words[locale];
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [lookup, setLookup] = useState<Lookup>();
  const [selected, setSelected] = useState(0);
  const current = lookup?.items[selected];
  const data = { slug, email: email.trim().toLowerCase(), lang: locale };

  useEffect(() => {
    if (!lookup) return;
    const expire = () => {
      if (Date.now() < lookup.expires) return;
      setLookup(undefined);
      setMessage(w.lookupExpired);
    };
    const timer = window.setTimeout(expire, Math.max(0, lookup.expires - Date.now()));
    document.addEventListener('visibilitychange', expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  }, [lookup, w.lookupExpired]);

  async function submit(action: 'send' | 'check' | 'more' | 'end') {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (action === 'send') {
        if (host.orderCode) setCode(await host.orderCode(data));
        else {
          await api(ok, '', path, post(data));
          setCode('');
          setMessage(w.sent);
        }
        setSent(true);
      } else if (action === 'end' && lookup) {
        setLookup(undefined);
        setEmail('');
        await api(ok, '', path, post({ ...data, access: lookup.access, close: true }));
      } else {
        const start = Date.now();
        const page = await api(
          recoveryPage,
          '',
          path,
          post({
            ...data,
            ...(action === 'check'
              ? { code: code.trim() }
              : { access: lookup?.access, before: lookup?.items.at(-1)?.buyer }),
          })
        );
        if (action === 'more') {
          setLookup((previous) =>
            previous && previous.access === page.access
              ? { ...previous, items: [...previous.items, ...page.items], more: page.more }
              : previous
          );
        } else {
          setSelected(0);
          setSent(false);
          setCode('');
          setLookup({ ...page, email: data.email, expires: start + page.seconds * 1000 });
        }
      }
    } catch {
      setMessage(w.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details data-guest-mailbox="" className="border-t border-[var(--border-color)] pt-4 space-y-3">
      <summary className="cursor-pointer text-sm font-semibold">{w.mailbox}</summary>
      <p className="text-sm leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
        {w.mailHint}
      </p>
      {!lookup && (
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(sent ? 'check' : 'send');
          }}
        >
          <label className="text-sm grid gap-1 min-w-0">
            {w.email}
            <input
              type="email"
              autoComplete="email"
              className="acct-input min-w-0"
              required
              maxLength={254}
              value={email}
              disabled={busy}
              onChange={(e) => {
                setEmail(e.target.value);
                setCode('');
                setSent(false);
                setMessage('');
              }}
            />
          </label>
          {sent && (
            <label className="text-sm grid gap-1 min-w-0">
              {w.code}
              <input
                autoComplete="one-time-code"
                className="acct-input min-w-0"
                required
                value={code}
                disabled={busy}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
          )}
          <button type="submit" disabled={busy} className="acct-btn-primary self-end">
            {sent ? w.find : w.sendOrder}
          </button>
          {sent && (
            <button
              type="button"
              className="acct-btn-secondary"
              disabled={busy}
              onClick={() => void submit('send')}
            >
              {w.resend}
            </button>
          )}
        </form>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {lookup && (
        <>
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            {current ? (
              <select
                aria-label={w.id}
                className="acct-input min-w-0 flex-1 basis-52"
                value={selected}
                onChange={(e) => setSelected(Number(e.target.value))}
              >
                {lookup.items.map((item, i) => (
                  <option key={item.buyer} value={i}>
                    {item.requestId}
                  </option>
                ))}
              </select>
            ) : (
              <p role="status" className="text-sm">
                {w.noGuest}
              </p>
            )}
            {lookup.more && (
              <button
                disabled={busy}
                className="acct-btn-secondary"
                type="button"
                onClick={() => void submit('more')}
              >
                {w.more}
              </button>
            )}
            <button
              disabled={busy}
              className="acct-btn-secondary"
              type="button"
              onClick={() => void submit('end')}
            >
              {w.endLookup}
            </button>
          </div>
          {current &&
            render({ ...current, email: lookup.email, slug, token: `${lookup.access}.${current.buyer}` })}
        </>
      )}
    </details>
  );
}
