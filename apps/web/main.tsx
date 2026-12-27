import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { Globe, Layers } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Access, Account, ok, usePerson } from './auth';
import { ManageContent } from './Content';
import { Group } from './Group';
import initial from './i18n/zh-CN';
import { Manage } from './manage';
import { Pricing } from './Pricing';
import { SeatSettings, Seats } from './Seats';
import { api, issue } from './shop';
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
const Rotation = React.lazy(() => import('./Rotation').then((m) => ({ default: m.Rotation })));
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
const Developer = React.lazy(() => import('./Developer'));
const Forms = React.lazy(() => import('./Forms'));
const Notifications = React.lazy(() => import('./Notifications'));
const Staff = React.lazy(() => import('./Staff'));
const Supply = React.lazy(() => import('./Supply'));
const Desk = React.lazy(() => import('./Desk'));
const Shop = React.lazy(() => import('./Checkout'));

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
                  (key !== 'manage' || user.role === 'admin' || (!!user.duty && user.duty !== 'support')) &&
                  (key !== 'agent' || user.role === 'agent')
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
            <React.Suspense fallback={<main>{t.busy}</main>}>
              <Shop
                email={user.email}
                slug={user.slug}
                admin={user.role === 'admin'}
                t={t}
                session={session}
                lang={lang}
                active={tab === 'store'}
              />
            </React.Suspense>
          </div>
          <React.Suspense fallback={<main>{t.busy}</main>}>
            {tab === 'finance' && <Finance session={session} user={user} t={t} lang={lang} />}
            {tab === 'manage' && user.role !== 'admin' && user.duty && (
              <main>
                {['operations', 'finance', 'audit'].includes(user.duty) && (
                  <Desk
                    session={session}
                    t={t}
                    lang={lang}
                    duty={
                      user.duty === 'operations'
                        ? 'operations'
                        : user.duty === 'finance'
                          ? 'finance'
                          : 'audit'
                    }
                  />
                )}
                {(user.duty === 'operations' || user.duty === 'warehouse' || user.duty === 'procurement') && (
                  <Supply session={session} t={t} lang={lang} duty={user.duty} />
                )}
              </main>
            )}
            {tab === 'manage' && user.role === 'admin' && (
              <>
                <main>
                  <Desk session={session} lang={lang} t={t} />
                  <Supply session={session} lang={lang} t={t} />
                  <Forms t={t} lang={lang} session={session} />
                  <Operations session={session} t={t} lang={lang} />
                  <Trading t={t} session={session} />
                </main>
                <Manage session={session} t={t} />
                <main>
                  <FulfillmentSettings session={session} t={t} lang={lang} />
                  <Rotation session={session} lang={lang} t={t} />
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
                <Developer t={t} session={session} lang={lang} />
                <Reseller t={t} session={session} lang={lang} />
              </main>
            )}
            {tab === 'support' && <Support user={user} t={t} session={session} lang={lang} />}
            {tab === 'account' && (
              <main>
                {user.role !== 'member' && <Branches t={t} session={session} lang={lang} user={user} />}
                <Notifications t={t} session={session} lang={lang} admin={user.role === 'admin'} />
                {!user.guest && <Staff t={t} lang={lang} session={session} admin={user.role === 'admin'} />}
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
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
