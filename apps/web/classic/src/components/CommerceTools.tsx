import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { journey } from '../../../JourneyText';
import { getAuthToken } from '../api/http';
import { useI18n } from '../i18n';
import { dictionary } from './commerce-copy';
import './commerce-tools.css';

const Operations = lazy(() => import('../../../Operations').then((m) => ({ default: m.Operations })));
const FulfillmentSettings = lazy(() =>
  import('../../../Fulfillment').then((m) => ({ default: m.FulfillmentSettings }))
);
const Sites = lazy(() => import('../../../Sites').then((m) => ({ default: m.Sites })));
const Reports = lazy(() => import('../../../Reports').then((m) => ({ default: m.Reports })));
const Statements = lazy(() => import('../../../Statements').then((m) => ({ default: m.Statements })));
const Returns = lazy(() => import('../../../Returns').then((m) => ({ default: m.Returns })));
const RefundQueue = lazy(() => import('../../../RefundQueue').then((m) => ({ default: m.RefundQueue })));
const Hooks = lazy(() => import('../../../Hooks').then((m) => ({ default: m.Hooks })));
const Trading = lazy(() => import('../../../Trading').then((m) => ({ default: m.Trading })));
const Upstream = lazy(() => import('../../../Upstream').then((m) => ({ default: m.Upstream })));
const Assets = lazy(() => import('../../../Assets'));
const Notifications = lazy(() => import('../../../Notifications'));
const Staff = lazy(() => import('../../../Staff'));
const Desk = lazy(() => import('../../../Desk'));
const Supply = lazy(() => import('../../../Supply'));
const groups = {
  account: ['assets', 'inbox', 'refunds', 'team'],
  overview: ['desk'],
  orders: ['operations', 'fulfillment'],
  products: ['supply', 'rules', 'sites'],
  finance: ['reports', 'statements', 'returns', 'refunds'],
  settings: ['hooks', 'trading', 'team'],
  upstreams: ['upstream'],
} as const;
type Tool = (typeof groups)[keyof typeof groups][number];
export function CommerceTools({
  area,
  support,
  finance,
}: {
  area: string;
  support: (id: string) => void;
  finance?: () => void;
}) {
  const { locale: lang } = useI18n();
  const go = useNavigate();
  const [selected, set] = useState<Tool>();
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } },
      })
  );
  const session = getAuthToken();
  if (!session || !Object.hasOwn(groups, area)) return null;
  const common = { session, lang, t: dictionary[lang] };
  const w = journey(lang);
  const panels = {
    team: <Staff {...common} admin={area === 'settings'} showDesk={area === 'account'} />,
    assets: (
      <Assets
        expanded
        {...common}
        admin={false}
        due={0}
        onBuy={(item) => go(`/item/${item.sku}`)}
        onSupport={support}
      />
    ),
    rules: (
      <Assets
        expanded
        {...common}
        admin
        due={0}
        onBuy={(item) => go(`/item/${item.sku}`)}
        onSupport={support}
      />
    ),
    inbox: <Notifications expanded {...common} admin={false} />,
    desk: finance && <Desk {...common} onSupport={support} onFinance={finance} />,
    supply: <Supply {...common} />,
    operations: <Operations {...common} />,
    fulfillment: <FulfillmentSettings {...common} />,
    sites: <Sites {...common} />,
    reports: <Reports {...common} />,
    statements: <Statements {...common} />,
    returns: <Returns {...common} />,
    refunds: <RefundQueue showEmpty {...common} />,
    hooks: <Hooks {...common} />,
    trading: <Trading {...common} />,
    upstream: <Upstream {...common} />,
  };
  return (
    <div className="mb-5 min-w-0">
      <div className="flex flex-wrap gap-2">
        {groups[area as keyof typeof groups].map((name) => (
          <button
            type="button"
            key={name}
            data-tool={name}
            aria-expanded={selected === name}
            className="border border-[var(--border-color)] rounded-full px-4 py-2 text-sm font-medium cursor-pointer hover:text-[var(--accent)] aria-expanded:bg-[var(--accent-soft)] aria-expanded:text-[var(--accent)]"
            onClick={() => set(selected === name ? undefined : name)}
          >
            {w(name)}
          </button>
        ))}
      </div>
      {selected && (
        <div
          className="acct-commerce rounded-2xl border border-[var(--border-color)] p-4 mt-3"
          data-panel={selected}
        >
          <QueryClientProvider client={client}>
            <Suspense fallback={common.t.busy}>{panels[selected]}</Suspense>
          </QueryClientProvider>
        </div>
      )}
    </div>
  );
}
