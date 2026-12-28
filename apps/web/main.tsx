import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { FileCode2, ReceiptText, Search, Wallet } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { Access, Account, ok, usePerson } from './auth';
import { AcctHubSeal } from './BrandIcon';
import { catalogWords, Language, navIcons, Theme } from './Catalog';
import initial from './i18n/zh-CN';
import { Seats } from './Seats';
import { api, issue } from './shop';
import './paper.css';

const Sidebar = React.lazy(() => import('./Sidebar').then((m) => ({ default: m.Sidebar })));
const Management = React.lazy(() => import('./Management'));
const Finance = React.lazy(() => import('./finance').then((m) => ({ default: m.Finance })));
const Reseller = React.lazy(() => import('./Reseller').then((m) => ({ default: m.Reseller })));
const Support = React.lazy(() => import('./Support').then((m) => ({ default: m.Support })));
const Branches = React.lazy(() => import('./Branches').then((m) => ({ default: m.Branches })));
const Referral = React.lazy(() => import('./Referral').then((m) => ({ default: m.Referral })));
const languages = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };
const managementLabels: Record<string, string> = {
  'zh-CN': '商家管理',
  'zh-TW': '商家管理',
  en: 'Management',
  ja: '店舗管理',
  ko: '상점 관리',
};
type Text = typeof initial;
const loaders: Record<string, () => Promise<{ default: Text }>> = {
  'zh-CN': async () => ({ default: initial }),
  'zh-TW': () => import('./i18n/zh-TW'),
  en: () => import('./i18n/en'),
  ja: () => import('./i18n/ja'),
  ko: () => import('./i18n/ko'),
};
const Developer = React.lazy(() => import('./Developer'));
const Notifications = React.lazy(() => import('./Notifications'));
const Staff = React.lazy(() => import('./Staff'));
const Shop = React.lazy(() => import('./Checkout'));

type Entry = {
  login?: typeof Access;
  banner?: React.ComponentType<{ lang: string; session: string; exit: () => void }>;
};
export function App(entry: Entry) {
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
      {...entry}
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
type SessionProps = Entry & {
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
      <Language.Provider value={props.lang}>
        <Shell {...props} />
      </Language.Provider>
    </QueryClientProvider>
  );
}

function Shell({
  login: Login = Access,
  banner: Banner,
  t,
  lang,
  setLang,
  session,
  changed,
  enter,
}: SessionProps) {
  const [supportOrder, setSupportOrder] = useState<string>();
  const [selection, setTab] = useState<'store' | 'manage' | 'finance' | 'agent' | 'support' | 'account'>(
    'store'
  );
  const me = usePerson(session);
  const user = me.data;
  const manageDuty = user?.role === 'admin' || user?.duty === 'support' ? undefined : user?.duty;
  const canManage = user?.role === 'admin' || !!manageDuty;
  const portals = (['finance', 'agent', 'support', 'account'] as const).filter(
    (k) => k !== 'agent' || user?.role === 'agent'
  );
  const tab = selection === 'manage' && !canManage ? 'store' : selection;
  const logout = useMutation({
    mutationFn: () => api(ok, session, '/auth/logout', { method: 'POST' }),
    onSuccess: () => enter(''),
    onError: (error) => {
      if (issue(error) === 'UNAUTHORIZED') enter('');
    },
  });
  const w = catalogWords(lang);
  function jump(id: string) {
    setTab('store');
    requestAnimationFrame(() => {
      const target = document.getElementById(id);
      if (target instanceof HTMLDialogElement) {
        target.showModal();
        return;
      }
      target?.scrollIntoView({ block: 'center' });
      target?.focus();
    });
  }
  const lost = me.error && issue(me.error) === 'UNAUTHORIZED';
  return (
    <>
      <header className="mast">
        <button
          type="button"
          className="wordmark"
          onClick={() => {
            setTab('store');
            window.scrollTo(0, 0);
          }}
        >
          <AcctHubSeal className="seal" />
          <span className="brand-wordmark font-editorial">AcctHub</span>
        </button>
        {!user && (
          <nav>
            <button type="button" aria-pressed="true" onClick={() => jump('offers-title')}>
              <navIcons.store />
              {w[9]}
            </button>
            <button type="button" onClick={() => jump('access')}>
              <ReceiptText />
              {w[10]}
            </button>
            <a
              href="https://github.com/GXSZone/AcctHub/blob/main/docs/checkout.md"
              target="_blank"
              rel="noreferrer"
            >
              <navIcons.support />
              {w[11]}
            </a>
            <a
              href="https://github.com/GXSZone/AcctHub/blob/main/docs/api-reference.md"
              target="_blank"
              rel="noreferrer"
            >
              <FileCode2 />
              {(
                {
                  'zh-CN': 'API 文档',
                  'zh-TW': 'API 文件',
                  ja: 'API ドキュメント',
                  ko: 'API 문서',
                } as Record<string, string>
              )[lang] ?? 'API Docs'}
            </a>
            <button type="button" onClick={() => jump('access')}>
              <navIcons.agent />
              {t.agent}
            </button>
          </nav>
        )}
        {user && !me.error && (
          <nav>
            {(['store', 'finance', 'manage', 'agent', 'support', 'account'] as const)
              .filter((key) => (key !== 'manage' || canManage) && (key !== 'agent' || user.role === 'agent'))
              .map((key) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={tab === key}
                  id={`nav-${key}`}
                  onClick={() => {
                    setSupportOrder(undefined);
                    setTab(key);
                  }}
                >
                  {React.createElement(navIcons[key])}
                  {key === 'store'
                    ? w[9]
                    : key === 'support'
                      ? w[11]
                      : key === 'manage'
                        ? (w[12] ?? managementLabels[lang] ?? managementLabels.en)
                        : t[key]}
                </button>
              ))}
            <button type="button" onClick={() => jump('orders-title')}>
              <ReceiptText />
              {w[10]}
            </button>
          </nav>
        )}
        <div className="mast-tools">
          <button type="button" aria-label={t.search} onClick={() => jump('catalog-search')}>
            <Search />
          </button>
          <select aria-label={t.language} value={lang} onChange={(e) => setLang(e.target.value)}>
            {Object.entries(languages).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <Theme lang={lang} />
          {!session && (
            <button type="button" className="sign" onClick={() => jump('access')}>
              {w[13]}
            </button>
          )}
          {session && (
            <button type="button" aria-label={w[23]} onClick={() => jump('wallet')}>
              <Wallet />¥ CNY
            </button>
          )}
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
      {Banner && <Banner lang={lang} session={session} exit={() => enter('')} />}
      {logout.error && <main role="alert">{t[issue(logout.error)]}</main>}
      {!session ? (
        <Login lang={lang} t={t} enter={enter} changed={changed} />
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
                onSupport={(id) => {
                  setSupportOrder(id);
                  setTab('support');
                }}
              />
            </React.Suspense>
          </div>
          <React.Suspense fallback={<main>{t.busy}</main>}>
            {tab !== 'store' && tab !== 'manage' && (
              <div className="portal">
                <Sidebar
                  lang={lang}
                  title={tab === 'agent' ? t.agent : t.account}
                  eyebrow={tab === 'agent' ? 'STORE CONSOLE' : 'ACCOUNT'}
                  navGroups={[
                    {
                      groupLabel: t.account,
                      items: portals.map((id) => ({ id, label: t[id], icon: navIcons[id] })),
                    },
                    { groupLabel: t.store, items: [{ id: 'store', label: w[9], icon: navIcons.store }] },
                  ]}
                  activeTab={tab}
                  onSelectTab={(id) => {
                    setSupportOrder(undefined);
                    setTab(portals.find((p) => p === id) ?? 'store');
                  }}
                />
                <div>
                  {tab !== 'finance' && <h1 className="portal-title">{t[tab]}</h1>}
                  {tab === 'finance' && <Finance session={session} user={user} t={t} lang={lang} />}

                  {tab === 'agent' && user.role === 'agent' && (
                    <main>
                      <Finance session={session} user={user} t={t} lang={lang} agentOverview />
                      <Developer t={t} session={session} lang={lang} />
                      <Reseller t={t} session={session} lang={lang} />
                    </main>
                  )}
                  {tab === 'support' && (
                    <Support
                      orderId={supportOrder}
                      clear={() => setSupportOrder(undefined)}
                      user={user}
                      t={t}
                      session={session}
                      lang={lang}
                    />
                  )}
                  {tab === 'account' && (
                    <main>
                      {user.role !== 'member' && <Branches t={t} session={session} lang={lang} user={user} />}
                      <Notifications t={t} session={session} lang={lang} admin={user.role === 'admin'} />
                      {!user.guest && (
                        <Staff t={t} lang={lang} session={session} admin={user.role === 'admin'} />
                      )}
                      <Seats t={t} session={session} lang={lang} />
                      <Referral t={t} session={session} lang={lang} user={user} />
                    </main>
                  )}
                  {tab === 'account' && (
                    <Account
                      lang={lang}
                      user={user}
                      session={session}
                      t={t}
                      changed={() => enter('', true)}
                    />
                  )}
                </div>
              </div>
            )}
            {tab === 'manage' && canManage && (
              <Management
                onSupport={(id) => {
                  setSupportOrder(id);
                  setTab('support');
                }}
                onFinance={() => setTab('finance')}
                key={manageDuty ?? 'owner'}
                session={session}
                lang={lang}
                t={t}
                duty={manageDuty}
              />
            )}
          </React.Suspense>
        </>
      )}
    </>
  );
}
