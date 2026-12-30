import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { z } from 'zod';
import { advice } from './DeskAdvice';
import { deskWords } from './DeskWords';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const Analysis = lazy(() => import('./DeskAnalysis'));
type Common = Props & {
  lang: string;
  onSupport?: (id: string) => void;
  onFinance?: () => void;
  duty?: 'operations' | 'finance' | 'audit';
  openPage?: (
    page: 'sites' | 'catalog' | 'operations' | 'trading' | 'supply' | 'upstream' | 'fulfillment' | 'hooks'
  ) => void;
};
function manages({ duty }: Common) {
  return !duty || duty === 'operations';
}
type Panel = Common & { selectOrder: (id: string) => void };
const cents = z.string().regex(/^-?\d+$/);
const topic = z.enum([
  'funding',
  'payment',
  'chain',
  'refund',
  'supply',
  'fulfillment',
  'support',
  'inventory',
  'finance',
  'statement',
  'mail',
  'hook',
  'job',
]);
const action = z.enum(['take', 'escalate', 'review']);
const row = z.object({ sales: cents, profit: cents, cost: cents, commission: cents });
const summary = z.object({
  store: z.object({
    branded: z.boolean(),
    paused: z.boolean(),
    catalog: z.boolean(),
    stocked: z.boolean(),
    merchant: z.boolean(),
    delivered: z.boolean(),
    orders: z.number(),
    wallets: cents,
    unearned: cents,
    stock: cents,
    checked: z.string().nullable(),
  }),
  week: row,
  days: row.extend({ day: z.string() }).array(),
});
const historyItem = z.object({
  revision: z.number(),
  action,
  owner: z.string(),
  changed: z.string(),
  note: z.string(),
});
const routingText: Record<string, string[]> = {
  'zh-CN': [
    '处理店铺',
    '合作方',
    '请到供货市场审核采购退款，消费者退款需单独核对',
    '请到供货市场核对转账凭证并确认收款',
    '请核对供货成本、规格和质保，恢复原条件或重新签约',
    '等待对方处理，勿重复操作',
  ],
  'zh-TW': [
    '處理店鋪',
    '合作方',
    '請到供貨市場審核採購退款，消費者退款需單獨核對',
    '請到供貨市場核對轉帳憑證並確認收款',
    '請核對供貨成本、規格及保固，恢復原條件或重新簽約',
    '等待對方處理，請勿重複操作',
  ],
  en: [
    'Responsible shop',
    'Partner',
    'Review the purchase refund in the supply market. Check the customer refund separately.',
    'Verify the transfer and confirm receipt in the supply market.',
    'Check cost, variant and warranty. Restore terms or sign a new agreement.',
    'Waiting for the partner. Do not resubmit.',
  ],
  ja: [
    '担当店舗',
    '取引先',
    '供給市場で仕入返金を審査し、購入者への返金は別途確認してください',
    '供給市場で振込明細を確認して受領してください',
    '原価・仕様・保証を確認し、条件を戻すか再契約してください',
    '相手の処理待ちです。再送しないでください',
  ],
  ko: [
    '담당 상점',
    '거래처',
    '공급 시장에서 매입 환불을 검토하고 고객 환불은 별도로 확인하세요',
    '공급 시장에서 이체 증빙을 확인하고 수령을 승인하세요',
    '원가, 사양, 보증을 확인하고 기존 조건을 복원하거나 재계약하세요',
    '거래처 처리 대기 중입니다. 다시 요청하지 마세요',
  ],
};
const incident = z.object({
  routing: z
    .object({
      type: z.enum(['procurement', 'settlement', 'terms']),
      responsible: z.string(),
      counterpart: z.string(),
      actionable: z.boolean(),
    })
    .nullable(),
  kind: topic,
  reason: z.enum([...topic.options, 'unallocated', 'alipay', 'late', 'failed', 'review', 'unknown']),
  sku: z.uuid().nullable(),
  title: z.string().nullable(),
  generation: z.number().nullable(),
  ref: z.string(),
  priority: z.number(),
  opened: z.string().nullable(),
  amount: cents.nullable(),
  attempts: z.number(),
  receipt: z.uuid().nullable(),
  provider: z.string().nullable(),
  purchase: z.uuid().nullable(),
  revision: z.number(),
  action: action.nullable(),
  owner: z.string().nullable(),
  changed: z.string().nullable(),
  note: z.string().nullable(),
});
const pageOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), more: z.boolean() });
const incidents = pageOf(incident).extend({ counts: z.array(z.object({ kind: topic, total: z.number() })) });
const account = z.object({ buyer: z.uuid(), customer: z.string(), suspended: z.boolean(), tag: z.string() });
const order = z.object({
  id: z.uuid(),
  title: z.string(),
  price: cents,
  created: z.string(),
  state: z.enum(['reserved', 'claimed', 'refunded', 'revoked']),
});
const profile = z.object({
  profile: account.extend({
    revision: z.number(),
    note: z.string(),
    wallet: cents,
    promo: cents,
    referred: z.number(),
    active: z.number(),
  }),
  summary: z.object({ orders: z.number(), returns: z.number(), spent: cents, contribution: cents }),
  orders: z.array(order.extend({ support: z.string().nullable() })),
});
const funds = z.object({
  order: order.extend({
    buyer: z.uuid(),
    cost: cents,
    discount: cents,
    promo: cents,
    fee: cents,
    estimate: cents,
    processing: cents.nullable(),
    collector: z.string().nullable(),
    cart: z.uuid().nullable(),
    channelTotal: cents.nullable(),
    external: cents,
    wallet: cents,
    provider: z.string().nullable(),
    receipt: z.uuid().nullable(),
    returnState: z.string().nullable(),
  }),
  entries: z.array(
    z.object({
      event: z.string(),
      debit: z.string(),
      credit: z.string(),
      cents,
      at: z.string(),
      contribution: cents,
    })
  ),
});
const saved = z.object({ revision: z.number() });

// 汇总金额可能超过单笔 bigint 上限，始终保留分值精度。
function money(raw: string) {
  const n = BigInt(raw),
    abs = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}¥${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}
function useDesk<T>(schema: z.ZodType<T>, session: string, path: string) {
  return useQuery({
    queryKey: ['desk', path],
    queryFn: ({ signal }) => api(schema, session, `/manage/desk/${path}`, { signal }),
    retry: false,
    refetchOnWindowFocus: false,
  });
}
function Pager({
  t,
  page,
  more,
  set,
}: {
  t: Props['t'];
  page: number;
  more: boolean;
  set: (n: number) => void;
}) {
  if (!more && page === 1) return null;
  return (
    <div className="inline">
      <button className="plain" type="button" disabled={page <= 1} onClick={() => set(page - 1)}>
        {t.previous}
      </button>
      {page}
      <button className="plain" type="button" disabled={!more} onClick={() => set(page + 1)}>
        {t.next}
      </button>
    </div>
  );
}
function Overview({ session, t, lang, openPage, duty }: Common) {
  const w = deskWords(lang);
  const { data, error } = useDesk(summary, session, 'summary');
  if (error) return <p role="alert">{t[issue(error)]}</p>;
  if (!data) return <p>{t.busy}</p>;
  const { store, days, week } = data;
  const destinations = ['sites', 'catalog', 'catalog', null, 'operations', null, 'trading'] as const;
  const ready = [
    store.branded,
    store.catalog,
    store.stocked,
    store.merchant,
    store.delivered,
    !!store.checked,
    !store.paused,
  ];
  return (
    <>
      <div className="grid">
        {[
          [w.sales, money(days[0].sales)],
          [w.profit, money(days[0].profit)],
          [w.orders, String(store.orders)],
        ].map(([key, value]) => (
          <article key={key}>
            <small>
              {w.today} · UTC · {key}
            </small>
            <h2>{value}</h2>
          </article>
        ))}
      </div>
      <details open={!store.orders && (!store.catalog || !store.delivered)}>
        <summary>
          {w.setup} · {ready.filter(Boolean).length}/{ready.length}
        </summary>
        <ol>
          {w.steps.map((label, i) => {
            const page = destinations[i];
            return (
              <li key={label}>
                {ready[i] ? '✓' : '○'}{' '}
                {page && openPage && !duty ? (
                  <button
                    type="button"
                    className="plain"
                    style={{ display: 'inline', marginBlock: 3, padding: '6px 10px', textAlign: 'start' }}
                    onClick={() => openPage(page)}
                  >
                    {label}
                  </button>
                ) : (
                  label
                )}
              </li>
            );
          })}
        </ol>
      </details>
      <details>
        <summary>
          {w.trend} · {money(week.profit)}
        </summary>
        <p>{w.fees}</p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ whiteSpace: 'nowrap', borderSpacing: '1em .5em', textAlign: 'right' }}>
            <thead>
              <tr>
                {['UTC', w.sales, w.cost, w.commission, w.profit].map((label) => (
                  <th key={label}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((day) => (
                <tr key={day.day}>
                  <th scope="row">{day.day}</th>
                  {[day.sales, day.cost, day.commission, day.profit].map((raw, i) => (
                    <td key={['sales', 'cost', 'commission', 'profit'][i]}>{money(raw)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          {w.wallets} {money(store.wallets)} · {w.unearned} {money(store.unearned)} · {w.stock}{' '}
          {money(store.stock)}
        </p>
      </details>
    </>
  );
}
function History({ session, lang, t, item }: Common & { item: z.infer<typeof incident> }) {
  const [page, set] = useState(1),
    w = deskWords(lang);
  const query = new URLSearchParams({ kind: item.kind, ref: item.ref, page: String(page) });
  const { data, error } = useDesk(pageOf(historyItem), session, `history?${query}`);
  if (error) return <p role="alert">{t[issue(error)]}</p>;
  if (!data) return <p>{t.busy}</p>;
  return (
    <>
      {data.items.map((h) => (
        <p key={h.revision}>
          {new Date(h.changed).toLocaleString(lang)} · {h.owner} · {w[h.action]} · {h.note}
        </p>
      ))}
      <Pager t={t} page={page} set={set} more={data.more} />
    </>
  );
}
function Case({ item, selectOrder, ...props }: Panel & { item: z.infer<typeof incident> }) {
  const { t, lang, session } = props,
    w = deskWords(lang);
  const [show, setShow] = useState(false);
  const client = useQueryClient();
  const record = useMutation({
    mutationFn: (form: FormData) =>
      api(
        saved,
        session,
        '/manage/desk/issues',
        post({
          kind: item.kind,
          ref: item.ref,
          revision: item.revision,
          note: form.get('note'),
          action: form.get('action'),
        })
      ),
    onSettled: () =>
      client.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'desk' && /^(issues|history)\?/.test(String(q.queryKey[1])),
      }),
  });
  const [responsible, peer, procurement, settlement, terms, waiting] = routingText[lang] ?? routingText.en;
  const finance = ['funding', 'finance', 'statement', 'refund', 'payment', 'chain'].includes(item.kind);
  const help = advice(lang);
  const target =
    item.kind === 'inventory'
      ? 'supply'
      : item.kind === 'supply'
        ? 'upstream'
        : item.kind === 'hook'
          ? 'hooks'
          : item.kind === 'fulfillment'
            ? 'fulfillment'
            : undefined;
  const retry = useMutation({
    mutationFn: () =>
      api(
        z.object({ ok: z.literal(true) }),
        session,
        '/manage/hooks/retry',
        post({ id: item.ref, generation: item.generation })
      ),
    onSettled: () =>
      client.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === 'hooks' ||
          (q.queryKey[0] === 'desk' && String(q.queryKey[1]).startsWith('issues?')),
      }),
  });
  return (
    <article data-issue={item.kind}>
      <strong>
        {item.priority === 0 && `${w.high} · `}
        {w.kinds[item.kind]}
      </strong>
      <p>
        <code>{item.ref}</code>
        {help.amount} · {item.amount ? money(item.amount) : help.unknown}
      </p>
      {item.sku && (
        <p>
          {item.title}
          <code>SKU · {item.sku}</code>
        </p>
      )}
      {item.purchase && (
        <code>
          {w.orderId} · {item.purchase}
        </code>
      )}
      <p>
        {item.routing ? (
          <>
            {responsible} · @{item.routing.responsible} · {peer} · @{item.routing.counterpart}
            <br />
            {item.routing.actionable ? { procurement, settlement, terms }[item.routing.type] : waiting}
          </>
        ) : (
          <>
            {item.reason === 'unknown' ? help.verify : help.manual} · {help.guide} · {help.steps[item.reason]}
          </>
        )}
      </p>
      {item.receipt && (
        <p>
          {item.provider} · {w.receipt} <code>{item.receipt}</code>
        </p>
      )}
      {item.opened && (
        <small>
          {new Date(item.opened).toLocaleString(lang)} · {w.attempts} {item.attempts}
        </small>
      )}
      {item.action && (
        <p>
          {item.owner} · {w[item.action]} · {item.note}
        </p>
      )}
      <div className="inline">
        {!item.routing && target && props.openPage && (!props.duty || target === 'supply') && (
          <button type="button" className="plain" onClick={() => props.openPage?.(target)}>
            {help[target]}
          </button>
        )}
        {!props.duty && item.kind === 'hook' && item.generation !== null && item.generation > 0 && (
          <button
            type="button"
            disabled={retry.isPending}
            onClick={async () => {
              if (await askDecision(help.retry)) retry.mutate();
            }}
          >
            {t.retry}
          </button>
        )}
        {retry.error && <p role="alert">{t[issue(retry.error)]}</p>}
        {item.purchase && (
          <button type="button" className="plain" onClick={() => selectOrder(item.purchase ?? '')}>
            {w.lookup}
          </button>
        )}
        {!item.routing && finance && props.onFinance && !props.duty && (
          <button type="button" className="plain" onClick={props.onFinance}>
            {w.financeLink}
          </button>
        )}
        {item.kind === 'support' && item.purchase && props.onSupport && !props.duty && (
          <button
            type="button"
            className="plain"
            onClick={() => {
              if (item.purchase) props.onSupport?.(item.purchase);
            }}
          >
            {w.supportLink}
          </button>
        )}
        {item.revision > 0 && (
          <button type="button" className="plain" aria-expanded={show} onClick={() => setShow(!show)}>
            {w.history} · {item.revision}
          </button>
        )}
      </div>
      {show && <History {...props} item={item} />}
      {manages(props) && (
        <form
          key={item.revision}
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (!record.isPending) record.mutate(new FormData(e.currentTarget));
          }}
        >
          <select name="action" aria-label={w.history}>
            {action.options.map((key) => (
              <option key={key} value={key}>
                {w[key]}
              </option>
            ))}
          </select>
          <input name="note" aria-label={w.note} placeholder={w.note} required maxLength={300} />
          <button type="submit" disabled={record.isPending}>
            {t.save}
          </button>
        </form>
      )}
      {manages(props) && <Notice t={t} result={record} />}
    </article>
  );
}
function Inbox(props: Panel) {
  const { lang, t, session } = props,
    w = deskWords(lang);
  const [kind, choose] = useState(''),
    [page, set] = useState(1);
  const { data, error } = useDesk(incidents, session, `issues?page=${page}${kind ? `&kind=${kind}` : ''}`);
  if (error) return <p role="alert">{t[issue(error)]}</p>;
  if (!data) return <p>{t.busy}</p>;
  return (
    <>
      <p>{w.reminder}</p>
      <div className="inline">
        <button
          className={kind ? 'plain' : ''}
          type="button"
          onClick={() => {
            choose('');
            set(1);
          }}
        >
          {w.all} · {data.counts.reduce((sum, item) => sum + item.total, 0)}
        </button>
        {data.counts.map((item) => (
          <button
            key={item.kind}
            className={kind === item.kind ? '' : 'plain'}
            type="button"
            onClick={() => {
              choose(item.kind);
              set(1);
            }}
          >
            {w.kinds[item.kind]} · {item.total}
          </button>
        ))}
      </div>
      {data.items.length === 0 && <p>{t.empty}</p>}
      {data.items.map((item) => (
        <Case key={`${item.kind}:${item.ref}`} {...props} item={item} />
      ))}
      <Pager t={t} page={page} set={set} more={data.more} />
    </>
  );
}

function Profile({ buyer, session, t, lang, selectOrder }: Panel & { buyer: string }) {
  const w = deskWords(lang),
    client = useQueryClient();
  const path = `customers/${buyer}`;
  const { data, error } = useDesk(profile, session, path);
  const save = useMutation({
    mutationFn: (form: FormData) =>
      api(
        saved,
        session,
        `/manage/desk/${path}`,
        post({ tag: form.get('tag'), note: form.get('note'), revision: Number(form.get('revision')) })
      ),
    onSettled: () =>
      client.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'desk' && String(q.queryKey[1]).startsWith('customers'),
      }),
  });
  if (error) return <p role="alert">{t[issue(error)]}</p>;
  if (!data) return <p>{t.busy}</p>;
  const { summary, profile: p, orders } = data;
  return (
    <article>
      <strong>
        {p.customer} {p.suspended && w.suspended}
      </strong>
      <code>{buyer}</code>
      <p>
        {t.wallet} {money(p.wallet)} · {t.promo} {money(p.promo)}
      </p>
      <p>
        {w.spent} {money(summary.spent)} · {w.contribution} {money(summary.contribution)}
      </p>
      <p>
        {w.all} {summary.orders} · {w.refunds} {summary.returns} · {w.seats} {p.active} · {w.referrals}{' '}
        {p.referred}
      </p>
      <form
        key={p.revision}
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          if (!save.isPending) save.mutate(new FormData(e.currentTarget));
        }}
      >
        <input type="hidden" name="revision" value={p.revision} />
        <label>
          {w.tag}
          <input name="tag" defaultValue={p.tag} maxLength={40} />
        </label>
        <label>
          {w.note}
          <input name="note" defaultValue={p.note} maxLength={300} />
        </label>
        <button type="submit" disabled={save.isPending}>
          {t.save}
        </button>
      </form>
      <Notice t={t} result={save} />
      <h3>{w.recent}</h3>
      {!orders.length && <p>{t.empty}</p>}
      {orders.map((item) => (
        <div className="inline" key={item.id}>
          <button type="button" className="plain" onClick={() => selectOrder(item.id)}>
            {item.title} · {money(item.price)} · {t[item.state]}
          </button>
          {new Date(item.created).toLocaleDateString(lang)}
          {item.support && w.supportLink}
        </div>
      ))}
    </article>
  );
}
function Customers(props: Panel) {
  const { lang, t, session } = props,
    w = deskWords(lang);
  const [q, search] = useState(''),
    [page, set] = useState(1),
    [id, choose] = useState('');
  const { data, error } = useDesk(
    pageOf(account),
    session,
    `customers?${new URLSearchParams({ q, page: String(page) })}`
  );
  return (
    <>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          search(String(new FormData(e.currentTarget).get('q')).trim());
          set(1);
          choose('');
        }}
      >
        <input type="search" name="q" aria-label={w.search} placeholder={w.search} maxLength={254} />
        <button type="submit">{t.search}</button>
      </form>
      {error ? (
        <p role="alert">{t[issue(error)]}</p>
      ) : !data ? (
        <p>{t.busy}</p>
      ) : (
        <>
          <div className="inline">
            {data.items.length === 0 && <p>{t.empty}</p>}
            {data.items.map((a) => (
              <button
                key={a.buyer}
                type="button"
                className={id === a.buyer ? '' : 'plain'}
                onClick={() => choose(a.buyer)}
              >
                {a.customer} · {a.buyer.slice(0, 8)} {a.tag} {a.suspended && w.suspended}
              </button>
            ))}
          </div>
          <Pager
            t={t}
            page={page}
            set={(next) => {
              set(next);
              choose('');
            }}
            more={data.more}
          />
          {id && <Profile key={id} {...props} buyer={id} />}
        </>
      )}
    </>
  );
}
export function OrderFunds({ id, lang, t, session }: Common & { id: string }) {
  const w = deskWords(lang);
  const { data, error } = useDesk(funds, session, `orders/${id}`);
  if (error) return <p role="alert">{t[issue(error)]}</p>;
  if (!data) return <p>{t.busy}</p>;
  const { order: o, entries } = data;
  return (
    <article>
      <strong>
        {o.title} · {t[o.state]}
      </strong>
      <p>
        <code>{o.id}</code> · {new Date(o.created).toLocaleString(lang)}
      </p>
      <p>
        {w.price} {money(o.price)} · {w.coupon} {money(o.discount)} · {w.snapshot} {money(o.cost)}
      </p>
      <p>
        {w.wallet} {money(o.wallet)} · {t.promo} {money(o.promo)} · {w.external} {money(o.external)}
      </p>
      <p>
        {t.netFee} {money(o.fee)} · {t.estimatedFee} {money(o.estimate)} · {t.actualFee}{' '}
        {o.processing === null ? '—' : money(o.processing)}
      </p>
      {o.collector && (
        <p>
          {w.external} · {o.collector}
        </p>
      )}
      {o.cart && o.channelTotal && (
        <p>
          {w.receipt} · {money(o.channelTotal)} · <code>{o.cart}</code>
        </p>
      )}
      {o.receipt && (
        <p>
          {o.provider} · {w.receipt} <code>{o.receipt}</code> · {w.returns} {o.returnState ?? '—'}
        </p>
      )}
      <strong>
        {w.contribution} {entries.length ? money(entries[0].contribution) : '—'}
      </strong>
      <h3>{w.entries}</h3>
      {!entries.length && <p>{t.empty}</p>}
      {entries.map((line) => (
        <div key={line.event}>
          <p>
            {new Date(line.at).toLocaleString(lang)} · {money(line.cents)} · {line.debit} → {line.credit}
            <br />
            <code>{line.event}</code>
          </p>
        </div>
      ))}
    </article>
  );
}
export default function Desk(props: Common) {
  const { lang, t } = props,
    w = deskWords(lang),
    client = useQueryClient();
  const [tab, change] = useState<'issues' | 'people' | 'lookup' | 'analysis'>('issues');
  const [id, setId] = useState('');
  function selectOrder(next: string) {
    setId(next);
    change('lookup');
    document.getElementById('desk-panel')?.scrollIntoView({ block: 'start' });
  }
  return (
    <section id="merchant-desk" style={{ overflowWrap: 'anywhere' }}>
      <div className="between">
        <h2>{w.title}</h2>
        <button
          type="button"
          className="plain"
          aria-label={`${w.title} · ${t.refresh}`}
          onClick={() => void client.invalidateQueries({ queryKey: ['desk'] })}
        >
          {t.refresh}
        </button>
      </div>
      <Overview {...props} />
      <div id="desk-panel" className="inline">
        {(['issues', 'people', 'lookup', 'analysis'] as const)
          .filter((key) => key !== 'people' || manages(props))
          .map((key) => (
            <button
              key={key}
              id={`desk-${key}`}
              type="button"
              aria-pressed={tab === key}
              className={tab === key ? '' : 'plain'}
              onClick={() => change(key)}
            >
              {w[key]}
            </button>
          ))}
      </div>
      {tab === 'issues' ? (
        <Inbox {...props} selectOrder={selectOrder} />
      ) : tab === 'analysis' ? (
        <Suspense fallback={<p>{t.busy}</p>}>
          <Analysis t={t} lang={lang} session={props.session} />
        </Suspense>
      ) : tab === 'people' && manages(props) ? (
        <Customers {...props} selectOrder={selectOrder} />
      ) : (
        <>
          <form
            className="inline"
            onSubmit={(e) => {
              e.preventDefault();
              setId(String(new FormData(e.currentTarget).get('order')).toLowerCase().trim());
            }}
          >
            <input
              name="order"
              key={id}
              aria-label={w.orderId}
              placeholder={w.orderId}
              required
              defaultValue={id}
              maxLength={36}
            />
            <button type="submit">{t.search}</button>
          </form>
          {id &&
            (z.uuid().safeParse(id).success ? (
              <OrderFunds {...props} id={id} />
            ) : (
              <p role="alert">{t.INVALID}</p>
            ))}
        </>
      )}
    </section>
  );
}
