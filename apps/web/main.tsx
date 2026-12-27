import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { Copy, Globe, Layers, RefreshCw, Ticket } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Access, Account, ok, usePerson } from './auth';
import { Articles, ManageContent, StockAlert } from './Content';
import { FxPrice } from './Fx';
import { post } from './fields';
import { Group } from './Group';
import initial from './i18n/zh-CN';
import { Card, Manage, Redeem } from './manage';
import { History } from './orders';
import { Pricing } from './Pricing';
import { FilterOffers, useStorefront } from './PublicShop';
import { SeatSettings, Seats, Term } from './Seats';
import { type Action, api, issue, pendingOrder, useShop } from './shop';
import { Topup } from './Topup';
import { Usdt } from './Usdt';
import './style.css';

const FulfillmentSettings = React.lazy(() =>
  import('./Fulfillment').then((m) => ({ default: m.FulfillmentSettings }))
);
const Finance = React.lazy(() => import('./finance').then((m) => ({ default: m.Finance })));
const Reseller = React.lazy(() => import('./Reseller').then((m) => ({ default: m.Reseller })));
const Support = React.lazy(() => import('./Support').then((m) => ({ default: m.Support })));
const Upstream = React.lazy(() => import('./Upstream').then((m) => ({ default: m.Upstream })));
const Sites = React.lazy(() => import('./Sites').then((m) => ({ default: m.Sites })));
const Branches = React.lazy(() => import('./Branches').then((m) => ({ default: m.Branches })));
const Hooks = React.lazy(() => import('./Hooks').then((m) => ({ default: m.Hooks })));
const Operations = React.lazy(() => import('./Operations').then((m) => ({ default: m.Operations })));
const Trading = React.lazy(() => import('./Trading').then((m) => ({ default: m.Trading })));
const Referral = React.lazy(() => import('./Referral').then((m) => ({ default: m.Referral })));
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
  const [lang, setLang] = useState(() => {
    const last = localStorage.getItem('accthub.lang');
    return last && Object.hasOwn(loaders, last) ? last : 'zh-CN';
  });
  const [t, setText] = useState(initial);
  const [session, setSession] = useState(() => sessionStorage.getItem('accthub.session') ?? '');
  const [generation, setGeneration] = useState(0);
  const [changed, setChanged] = useState(false);
  function enter(token: string, password = false) {
    if (token) sessionStorage.setItem('accthub.session', token);
    else sessionStorage.removeItem('accthub.session');
    setChanged(password);
    setSession(token);
    setGeneration((n) => n + 1);
  }
  useEffect(() => {
    let active = true;
    loaders[lang]().then(({ default: words }) => {
      if (active) {
        setText(words);
        localStorage.setItem('accthub.lang', lang);
        document.documentElement.lang = lang;
        document.title = `AcctHub · ${words.market}`;
      }
    });
    return () => {
      active = false;
    };
  }, [lang]);
  return (
    <Session
      key={generation}
      t={t}
      lang={lang}
      setLang={setLang}
      session={session}
      changed={changed}
      enter={enter}
    />
  );
}
type SessionProps = {
  t: Text;
  lang: string;
  setLang: (value: string) => void;
  session: string;
  changed: boolean;
  enter: (token: string, changed?: boolean) => void;
};
function Session(props: SessionProps) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, networkMode: 'always' },
          mutations: { retry: false, networkMode: 'always', gcTime: 0 },
        },
      })
  );
  useEffect(() => () => client.clear(), [client]);
  return (
    <QueryClientProvider client={client}>
      <Shell {...props} />
    </QueryClientProvider>
  );
}

function Shell({ t, lang, setLang, session, changed, enter }: SessionProps) {
  const [tab, setTab] = useState<'store' | 'manage' | 'finance' | 'agent' | 'support' | 'account'>('store');
  const me = usePerson(session);
  const user = me.data;
  const logout = useMutation({
    mutationFn: () => api(ok, session, '/auth/logout', { method: 'POST' }),
    onSuccess: () => enter(''),
    onError: (error) => {
      if (issue(error) === 'UNAUTHORIZED') enter('');
    },
  });
  const lost = me.error && issue(me.error) === 'UNAUTHORIZED';
  return (
    <>
      <header>
        <b>
          <Layers />
          AcctHub
        </b>
        {user && !me.error && (
          <nav>
            {(['store', 'finance', 'manage', 'agent', 'support', 'account'] as const)
              .filter(
                (key) =>
                  (key !== 'manage' || user.role === 'admin') && (key !== 'agent' || user.role === 'agent')
              )
              .map((key) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={tab === key}
                  id={`nav-${key}`}
                  onClick={() => setTab(key)}
                >
                  {t[key]}
                </button>
              ))}
          </nav>
        )}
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
            <button
              type="button"
              className="plain"
              id="logout"
              disabled={logout.isPending}
              onClick={() => (lost ? enter('') : logout.mutate())}
            >
              {t.exit}
            </button>
          )}
        </div>
      </header>
      {logout.error && <main role="alert">{t[issue(logout.error)]}</main>}
      {!session ? (
        <Access lang={lang} t={t} enter={enter} changed={changed} />
      ) : me.error ? (
        <main>
          <p role="alert">{t[issue(me.error)]}</p>
          <button type="button" onClick={() => me.refetch()}>
            {t.retry}
          </button>
        </main>
      ) : !user ? (
        <main>{t.busy}</main>
      ) : (
        <>
          <div hidden={tab !== 'store'}>
            <Shop
              email={user.email}
              slug={user.slug}
              admin={user.role === 'admin'}
              t={t}
              session={session}
              lang={lang}
              active={tab === 'store'}
            />
          </div>
          <React.Suspense fallback={<main>{t.busy}</main>}>
            {tab === 'finance' && <Finance session={session} user={user} t={t} lang={lang} />}
            {tab === 'manage' && user.role === 'admin' && (
              <>
                <main>
                  <Operations session={session} t={t} lang={lang} />
                  <Trading t={t} session={session} />
                </main>
                <Manage session={session} t={t} />
                <main>
                  <FulfillmentSettings session={session} t={t} lang={lang} />
                  <SeatSettings session={session} t={t} lang={lang} />
                  <Sites t={t} session={session} lang={lang} />
                  <ManageContent t={t} session={session} lang={lang} />
                  <Pricing t={t} session={session} admin lang={lang} />
                  <Group t={t} session={session} admin lang={lang} />
                  <Hooks session={session} t={t} lang={lang} />
                  <Upstream t={t} session={session} lang={lang} />
                </main>
              </>
            )}
            {tab === 'agent' && user.role === 'agent' && (
              <main>
                <Reseller t={t} session={session} lang={lang} />
              </main>
            )}
            {tab === 'support' && <Support user={user} t={t} session={session} lang={lang} />}
            {tab === 'account' && (
              <main>
                {user.role !== 'member' && <Branches t={t} session={session} lang={lang} user={user} />}
                <Seats t={t} session={session} lang={lang} />
                <Referral t={t} session={session} lang={lang} user={user} />
              </main>
            )}
            {tab === 'account' && (
              <Account lang={lang} user={user} session={session} t={t} changed={() => enter('', true)} />
            )}
          </React.Suspense>
        </>
      )}
    </>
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

function Shop({
  email,
  slug,
  admin,
  session,
  t,
  lang,
  active,
}: {
  email: string;
  slug: string;
  admin: boolean;
  session: string;
  t: Text;
  lang: string;
  active: boolean;
}) {
  const pendingKey = JSON.stringify(['accthub.purchase', slug, email]);
  const { store, action, refresh } = useShop(session, pendingKey);
  const site = useStorefront(slug);
  const [cmd, setCmd] = useState<Action | undefined>(() => pendingOrder(pendingKey));
  const draftKey = JSON.stringify(['accthub.checkout', slug, email]);
  const [draft, setDraft] = useState(() => pendingOrder(draftKey));
  const [latest, setLatest] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const { data } = store;
  const unknown =
    !action.isPending &&
    ((cmd?.kind === 'buy' && Boolean(pendingOrder(pendingKey))) ||
      (action.error && issue(action.error) === 'INTERNAL'));
  const blocked = Boolean(unknown || action.isPending);
  const [coupon, setCoupon] = useState(cmd?.kind === 'buy' ? (cmd.coupon ?? '') : '');
  const check = useMutation({
    mutationFn: (input: { sku: string; coupon: string }) =>
      api(z.object({ price: z.string().regex(/^[0-9]{1,18}$/) }), session, '/quote', post(input)),
  });
  const applied =
    cmd?.kind === 'buy' && cmd.coupon
      ? cmd.expectedCents
      : check.data && check.variables?.coupon === coupon.trim() && check.variables?.sku === cmd?.item.sku
        ? check.data.price
        : null;
  const needsQuote = cmd?.kind === 'buy' && Boolean(coupon.trim()) && !applied;
  function gap(value: string) {
    return BigInt(value) - BigInt(data?.balance ?? '0');
  }
  const remainder = draft?.kind === 'buy' ? gap(draft.expectedCents ?? draft.item.price) : 0n;
  const shortfall =
    cmd?.kind === 'buy' && !unknown && !needsQuote && data ? gap(applied ?? cmd.item.price) : 0n;
  function clearDraft() {
    setDraft(undefined);
    sessionStorage.removeItem(draftKey);
  }
  function ask(next: Action) {
    setCoupon(next.kind === 'buy' ? (next.coupon ?? '') : '');
    check.reset();
    action.reset();
    setCmd(next);
    dialog.current?.showModal();
  }
  function submit() {
    if (!cmd || action.isPending || needsQuote) return;
    if (cmd.kind === 'buy' && shortfall > 0n) {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          title: cmd.item.title,
          kind: cmd.item.kind,
          sku: cmd.item.sku,
          expectedCents: applied ?? cmd.item.price,
          coupon: applied ? coupon.trim().toUpperCase() : undefined,
          requestId: cmd.requestId,
        })
      );
      setDraft(pendingOrder(draftKey));
      dialog.current?.close();
      document.getElementById('funding')?.scrollIntoView({ block: 'center' });
      return;
    }
    if (cmd.kind === 'buy' && draft?.kind === 'buy' && draft.requestId === cmd.requestId) clearDraft();
    action.mutate(
      cmd.kind === 'buy' && applied ? { ...cmd, coupon: coupon.trim(), expectedCents: applied } : cmd,
      {
        onSuccess: (order) => {
          if (cmd.kind === 'buy') setLatest(order.id);
          dialog.current?.close();
          document.getElementById('order-search')?.scrollIntoView({ block: 'center' });
        },
        onError: (e) => {
          if (issue(e) !== 'INTERNAL') dialog.current?.close();
        },
      }
    );
  }
  return (
    <main>
      <div className="between">
        <h1 style={{ overflowWrap: 'anywhere' }}>{site.data?.brand || t.market}</h1>
        <button
          type="button"
          className="plain"
          disabled={store.isFetching}
          onClick={() => {
            refresh();
            site.refetch();
          }}
        >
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
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {site.data?.announcement || t.marketIntro}
            </p>
          </section>
          {site.data?.paused && <p role="alert">{t.PAUSED}</p>}
          <div id="funding">
            {draft?.kind === 'buy' && !unknown && (
              <article>
                <h2>
                  {draft.item.title} · {price(draft.expectedCents ?? draft.item.price)}
                </h2>
                <p>{t.fundNote}</p>
                {remainder > 0n ? (
                  <strong>
                    {t.shortfall} · {price(remainder.toString())}
                  </strong>
                ) : (
                  <button id="resume-buy" type="button" disabled={blocked} onClick={() => ask(draft)}>
                    {t.continueBuy}
                  </button>
                )}
                <button type="button" className="plain" onClick={clearDraft}>
                  {t.cancel}
                </button>
              </article>
            )}
          </div>
          <Redeem t={t} session={session} />
          <Topup
            t={t}
            session={session}
            lang={lang}
            shortfall={remainder > 0n && remainder <= 99999999n ? remainder : undefined}
          />
          <Usdt t={t} session={session} lang={lang} />
          {!admin && active && (
            <>
              <Pricing t={t} session={session} admin={false} lang={lang} />
              <Group t={t} session={session} admin={false} lang={lang} />
            </>
          )}
          <Articles slug={slug} />
          <h2>{t.offers}</h2>
          <FilterOffers items={data.offers} t={t}>
            {(items) => (
              <section className="grid">
                {items.map((item) => (
                  <article key={item.sku}>
                    <Ticket />
                    <h3>{item.title}</h3>
                    {item.options}
                    <Term days={item.serviceDays} />
                    {item.category && <small>{item.category}</small>}
                    {item.description && (
                      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.description}</p>
                    )}
                    <small>
                      {t[item.kind]} · {t.stock} · {item.available}
                    </small>
                    <div className="between">
                      <b>
                        {item.retail && item.retail !== item.price && <del>{price(item.retail)} </del>}
                        {price(item.price)}
                        <FxPrice cents={item.price} />
                      </b>
                      <button
                        type="button"
                        disabled={blocked || site.data?.paused || item.available <= 0}
                        onClick={() => ask({ kind: 'buy', item, requestId: crypto.randomUUID() })}
                      >
                        {item.available ? t.buy : t.SOLD_OUT}
                      </button>
                    </div>
                    {!item.available && <StockAlert t={t} session={session} lang={lang} sku={item.sku} />}
                  </article>
                ))}
              </section>
            )}
          </FilterOffers>
          <h2>{t.orders}</h2>
          <History t={t} session={session} key={latest}>
            {(item) => (
              <article key={item.id} className="between order">
                <div>
                  <b>{item.title}</b>
                  <small>
                    {price(item.price)} · {item.group_id && t.groups}{' '}
                    {item.reviewPending && item.state === 'reserved' ? t.pending : t[item.state]}
                  </small>
                  <code>{item.id}</code>
                </div>
                {active &&
                  item.state === 'claimed' &&
                  (item.kind === 'card' ? (
                    <Card session={session} t={t} id={item.id} />
                  ) : (
                    <License id={item.id} t={t} />
                  ))}
                {item.state === 'reserved' && (
                  <div className="buttons">
                    {!item.group_id && (
                      <button
                        type="button"
                        className="plain"
                        disabled={blocked}
                        onClick={() => ask({ kind: 'refund', item })}
                      >
                        {t.refund}
                      </button>
                    )}
                    {!item.reviewPending && (
                      <button type="button" disabled={blocked} onClick={() => ask({ kind: 'claim', item })}>
                        {item.kind === 'card' ? t.claimCard : t.claim}
                      </button>
                    )}
                  </div>
                )}
              </article>
            )}
          </History>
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
              {cmd.kind === 'claim' && cmd.item.kind === 'card' ? t.claimCard : t[cmd.kind]} ·{' '}
              {cmd.item.title}
            </h2>
            {cmd.kind === 'buy' ? (
              <>
                <form
                  className="inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!blocked && coupon.trim()) check.mutate({ sku: cmd.item.sku, coupon: coupon.trim() });
                  }}
                >
                  <input
                    name="coupon"
                    value={coupon}
                    disabled={blocked || check.isPending || !!cmd.coupon}
                    aria-label={t.coupon}
                    placeholder={t.couponHint}
                    maxLength={32}
                    onChange={(e) => {
                      setCoupon(e.target.value);
                      check.reset();
                    }}
                  />
                  <button
                    id="coupon-apply"
                    type="submit"
                    className="plain"
                    disabled={!coupon.trim() || check.isPending || blocked}
                  >
                    {t.apply}
                  </button>
                </form>
                {check.error && <p role="alert">{t[issue(check.error)]}</p>}
                <b>
                  {t.totalDue} {applied && !cmd.coupon && <del>{price(cmd.item.price)}</del>}{' '}
                  {price(applied ?? cmd.item.price)}
                </b>
              </>
            ) : (
              <b>{price(cmd.item.price)}</b>
            )}
            <p>
              {cmd.kind === 'buy'
                ? t.purchaseNote
                : cmd.kind === 'claim'
                  ? cmd.item.kind === 'card'
                    ? t.cardNote
                    : t.confirmClaim
                  : t.confirmRefund}
            </p>
            {shortfall > 0n && (
              <p>
                {t.shortfall} · {price(shortfall.toString())}
                <br />
                {t.fundNote}
              </p>
            )}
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
              <button type="button" disabled={action.isPending || needsQuote} onClick={submit}>
                {action.isPending
                  ? t.busy
                  : shortfall > 0n
                    ? t.fund
                    : unknown
                      ? t.retry
                      : cmd.kind === 'claim' && cmd.item.kind === 'card'
                        ? t.claimCard
                        : t[cmd.kind]}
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
