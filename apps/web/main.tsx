import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArrowRight, Copy, Globe, Layers, RefreshCw, Ticket } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { formatCny } from '../../packages/money';
import initial from './i18n/zh-CN';
import { type Action, issue, useShop } from './shop';
import './style.css';

const languages = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };
type Text = typeof initial;
const loaders: Record<string, () => Promise<{ default: Text }>> = {
  'zh-CN': async () => ({ default: initial }),
  'zh-TW': () => import('./i18n/zh-TW'),
  en: () => import('./i18n/en'),
  ja: () => import('./i18n/ja'),
  ko: () => import('./i18n/ko'),
};
const price = (cents: string) => `¥${formatCny(BigInt(cents))}`;

function App() {
  const [lang, setLang] = useState('zh-CN');
  const [t, setText] = useState(initial);
  const [session, setSession] = useState('');
  useEffect(() => {
    let active = true;
    loaders[lang]().then(({ default: words }) => {
      if (active) {
        setText(words);
        document.documentElement.lang = lang;
        document.title = `AcctHub · ${words.heading}`;
      }
    });
    return () => {
      active = false;
    };
  }, [lang]);
  return (
    <>
      <header>
        <b>
          <Layers />
          AcctHub
        </b>
        <div>
          <Globe size={16} />
          <select aria-label={t.language} value={lang} onChange={(e) => setLang(e.target.value)}>
            {Object.entries(languages).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {session && (
            <button type="button" className="plain" onClick={() => setSession('')}>
              {t.exit}
            </button>
          )}
        </div>
      </header>
      {session ? (
        <Session session={session} t={t} />
      ) : (
        <main className="login">
          <section className="cover">
            <Ticket size={42} />
            <h1>{t.heading}</h1>
            <p>{t.intro}</p>
          </section>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSession(String(new FormData(e.currentTarget).get('token')).trim());
            }}
          >
            <label htmlFor="token">{t.token}</label>
            <input id="token" name="token" type="password" required pattern=".*\S.*" autoComplete="off" />
            <small>{t.note}</small>
            <button type="submit">
              {t.enter}
              <ArrowRight size={17} />
            </button>
          </form>
        </main>
      )}
    </>
  );
}

function Session(props: { session: string; t: Text }) {
  const [client] = useState(() => new QueryClient());
  useEffect(() => () => client.clear(), [client]);
  return (
    <QueryClientProvider client={client}>
      <Shop {...props} />
    </QueryClientProvider>
  );
}

function License({ id, t }: { id: string; t: Text }) {
  const [status, setStatus] = useState<'copy' | 'copied' | 'manual'>('copy');
  return (
    <button
      className="plain"
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setStatus('copied');
        } catch {
          setStatus('manual');
        }
      }}
    >
      <Copy size={14} />
      {t[status]}
    </button>
  );
}

function Shop({ session, t }: { session: string; t: Text }) {
  const { store, action } = useShop(session);
  const [cmd, setCmd] = useState<Action>();
  const dialog = useRef<HTMLDialogElement>(null);
  const { data } = store;
  const unknown = action.error && issue(action.error) === 'INTERNAL';
  const blocked = Boolean(unknown || action.isPending);
  function ask(next: Action) {
    action.reset();
    setCmd(next);
    dialog.current?.showModal();
  }
  function submit() {
    if (!cmd || action.isPending) return;
    action.mutate(cmd, {
      onSuccess: () => dialog.current?.close(),
      onError: (e) => {
        if (issue(e) !== 'INTERNAL') dialog.current?.close();
      },
    });
  }
  return (
    <main>
      <div className="between">
        <h1>{t.heading}</h1>
        <button type="button" className="plain" disabled={store.isFetching} onClick={() => store.refetch()}>
          <RefreshCw size={15} />
          {t.refresh}
        </button>
      </div>
      {store.isPending && <p>{t.busy}</p>}
      {unknown && (
        <div role="alert" className="between">
          {t.unknown}
          <button type="button" onClick={() => dialog.current?.showModal()}>
            {t.retry}
          </button>
        </div>
      )}
      {store.error && <p role="alert">{t[issue(store.error)]}</p>}
      {action.error && !unknown && <p role="alert">{t[issue(action.error)]}</p>}
      {data && !store.error && (
        <>
          <section className="cover">
            <span>{t.wallet}</span>
            <strong>{price(data.balance)}</strong>
            <p>{t.intro}</p>
          </section>
          <h2>{t.offers}</h2>
          <section className="grid">
            {!data.offers.length && t.empty}
            {data.offers.map((item) => (
              <article key={item.sku}>
                <Ticket />
                <h3>{item.title}</h3>
                <small>
                  {t.stock} · {item.available}
                </small>
                <div className="between">
                  <b>{price(item.price)}</b>
                  <button
                    type="button"
                    disabled={blocked || item.available <= 0}
                    onClick={() => ask({ kind: 'buy', item, requestId: crypto.randomUUID() })}
                  >
                    {item.available ? t.buy : t.SOLD_OUT}
                  </button>
                </div>
              </article>
            ))}
          </section>
          <h2>{t.orders}</h2>
          {action.data && (
            <p role="status">
              {action.data.title} · {t[action.data.state]}
            </p>
          )}
          {!data.orders.length && <small>{t.empty}</small>}
          {data.orders.map((item) => (
            <article key={item.id} className="between order">
              <div>
                <b>{item.title}</b>
                <small>
                  {price(item.price)} · {t[item.state]}
                </small>
                <code>{item.id}</code>
              </div>
              {item.state === 'claimed' && <License id={item.id} t={t} />}
              {item.state === 'reserved' && (
                <div className="buttons">
                  <button
                    type="button"
                    className="plain"
                    disabled={blocked}
                    onClick={() => ask({ kind: 'refund', item })}
                  >
                    {t.refund}
                  </button>
                  <button type="button" disabled={blocked} onClick={() => ask({ kind: 'claim', item })}>
                    {t.claim}
                  </button>
                </div>
              )}
            </article>
          ))}
        </>
      )}
      <dialog
        ref={dialog}
        aria-labelledby="confirm"
        onCancel={(e) => {
          if (action.isPending) e.preventDefault();
        }}
      >
        {cmd && (
          <>
            <h2 id="confirm">
              {t[cmd.kind]} · {cmd.item.title}
            </h2>
            <b>{price(cmd.item.price)}</b>
            <p>
              {cmd.kind === 'buy' ? t.confirmBuy : cmd.kind === 'claim' ? t.confirmClaim : t.confirmRefund}
            </p>
            {unknown && <p role="alert">{t.unknown}</p>}
            <div className="buttons">
              <button
                type="button"
                className="plain"
                disabled={action.isPending}
                onClick={() => dialog.current?.close()}
              >
                {t.cancel}
              </button>
              <button type="button" disabled={action.isPending} onClick={submit}>
                {action.isPending ? t.busy : unknown ? t.retry : t[cmd.kind]}
              </button>
            </div>
          </>
        )}
      </dialog>
    </main>
  );
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
