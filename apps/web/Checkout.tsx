import { useMutation, useQuery } from '@tanstack/react-query';
import { Copy, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { checkout, pricePreview, type priceSnapshot } from '../../packages/contracts/store';
import { formatCny, MAX_CENTS } from '../../packages/money';
import Assets, { Favorite } from './Assets';
import { BrandBadge } from './BrandIcon';
import { icon, Notice, ProductRow } from './Catalog';
import { Articles, StockAlert } from './Content';
import { type FormHandle, PurchaseForm } from './Forms';
import { post, type Text } from './fields';
import { Group } from './Group';
import { HoldClock } from './HoldClock';
import { OrderDialog, Payments } from './Journey';
import { journey } from './JourneyText';
import { Card, Redeem } from './manage';
import { type Action, pendingOrder, snapshot } from './order-intent';
import { History } from './orders';
import { Pricing } from './Pricing';
import { FilterOffers, useStorefront, useStoreIntent } from './PublicShop';
import { Term } from './Seats';
import { supplyLabels } from './SupplyText';
import { api, issue, useShop } from './shop';
import { Topup } from './Topup';
import { Usdt } from './Usdt';

const price = (cents: string) => `¥${formatCny(BigInt(cents))}`;

const sources = {
  retail: ['原价', '原價', 'List price', '通常価格', '정가'],
  member: ['会员优惠', '會員優惠', 'Member savings', '会員割引', '회원 할인'],
  group: ['拼团', '拼團', 'Group deal', '共同購入', '공동 구매'],
  bundle: ['套装', '組合', 'Bundle', 'セット', '세트'],
  flash: ['限时特价', '限時特價', 'Flash sale', 'タイムセール', '한정 특가'],
  pick: ['选号加价', '選號加價', 'Selection premium', '指定料金', '선택 추가금'],
  bulk: ['阶梯价', '階梯價', 'Volume pricing', '数量割引', '수량 할인'],
  secret: ['专属价', '專屬價', 'Private price', '限定価格', '전용 가격'],
  reseller: ['分销价', '分銷價', 'Reseller price', '卸価格', '리셀러 가격'],
};
// 渠道面板负责发起请求。这里只订阅可用状态，避免晚到的渠道结果漏显示。
function useChannel(key: string) {
  return useQuery<{ enabled: boolean }, Error, boolean>({
    queryKey: [key],
    enabled: false,
    select: (row) => row.enabled,
  }).data;
}

function useChannels(cash: string) {
  const epay = useChannel('epay'),
    alipay = useChannel('alipay'),
    stripe = useChannel('topups');
  const networks = useQuery<{ networks: { network: string }[] }>({ queryKey: ['usdt'], enabled: false }).data
    ?.networks;
  return [
    ...(epay ? ['Epay'] : []),
    ...(alipay ? ['Alipay'] : []),
    ...(stripe && BigInt(cash) >= 500n ? ['Stripe'] : []),
    ...(networks ?? []).map((row) => `USDT ${row.network}`),
  ];
}

function PriceLines({
  lang,
  t,
  net,
  info,
}: {
  lang: string;
  t: Text;
  net: string;
  info: z.infer<typeof priceSnapshot>;
}) {
  const i = Math.max(['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang), 0);
  const saving = BigInt(info.retail) + BigInt(info.premium) - BigInt(net) - BigInt(info.discount);
  if (info.kind === 'retail' && info.discount === '0') return null;
  return (
    <small>
      {sources.retail[i]} {price(info.retail)}
      {info.kind !== 'retail' && (
        <>
          {' '}
          · {sources[info.kind][i]}{' '}
          {saving > 0n
            ? `−${price(String(saving))}`
            : info.premium !== '0'
              ? `+${price(info.premium)}`
              : price(net)}
        </>
      )}
      {info.discount !== '0' && (
        <>
          {' '}
          · {t.coupon} −{price(info.discount)}
        </>
      )}
    </small>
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

export default function Shop({
  email,
  slug,
  admin,
  session,
  t,
  lang,
  active,
  onSupport,
}: {
  email: string;
  slug: string;
  admin: boolean;
  session: string;
  t: Text;
  lang: string;
  active: boolean;
  onSupport: (id: string) => void;
}) {
  const pendingKey = JSON.stringify(['accthub.purchase', slug, email]);
  const { store, action, refresh, answers } = useShop(session, pendingKey);
  const site = useStorefront(slug);
  const [cmd, setCmd] = useState<Action | undefined>(() => pendingOrder(pendingKey));
  const held = store.data?.checkout;
  const receiptKey = `${pendingKey}.reservation`;
  const [receipt, setReceipt] = useState(() => {
    try {
      return z.uuid().safeParse(sessionStorage.getItem(receiptKey)).data ?? '';
    } catch {
      return '';
    }
  });
  const [inspected, inspect] = useState('');
  useEffect(() => {
    if (!held?.requestId) return;
    setReceipt(held.requestId);
    try {
      sessionStorage.setItem(receiptKey, held.requestId);
    } catch {
      /* 仍可通过支付结果列表找回。 */
    }
  }, [held?.requestId, receiptKey]);
  const resultId = !held && receipt && store.data ? receipt : '';
  useEffect(() => {
    if (!resultId) return;
    try {
      sessionStorage.removeItem(receiptKey);
    } catch {
      /* 此标识不影响资金操作。 */
    }
  }, [resultId, receiptKey]);
  const draft: Action | undefined = held
    ? {
        kind: 'buy',
        requestId: held.requestId,
        item: {
          title: held.title,
          instant: held.instant,
          warrantyDays: held.warrantyDays,
          kind: held.kind,
          sku: held.sku,
          price: String(BigInt(held.expectedCents) + BigInt(held.discount)),
          retail: held.retail ?? undefined,
          available: 0,
        },
        expectedCents: held.expectedCents,
        coupon: held.coupon ?? undefined,
        promoCents: held.promoCents ?? undefined,
      }
    : undefined;
  const resuming = cmd?.kind === 'buy' && cmd.requestId === held?.requestId;
  const reserve = useMutation({
    mutationFn: (request: Extract<Action, { kind: 'buy' }>) =>
      api(checkout, session, '/checkout', post(snapshot({ ...request, form: answers.current }).body)),
    onSettled: () => {
      answers.current = undefined;
    },
    onSuccess: async () => {
      await refresh();
      dialog.current?.close();
      document.getElementById('funding')?.scrollIntoView({ block: 'center' });
    },
    onError: () => {
      void refresh();
    },
  });
  const cancel = useMutation({
    mutationFn: (id: string) =>
      api(z.object({ ok: z.literal(true) }), session, `/checkout/${id}/cancel`, post({})),
    onSettled: () => refresh(),
  });
  const [latest, setLatest] = useState('');
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const current =
      feedback === 'orders-title' && action.data ? document.getElementById(`order-${action.data.id}`) : null;
    (current ?? document.getElementById(feedback))?.focus();
  }, [feedback, action.data]);
  const dialog = useRef<HTMLDialogElement>(null);
  const { data } = store;
  useStoreIntent(slug, active && !!data, data?.offers);
  const pending =
    !action.isPending &&
    (pendingOrder(pendingKey) ??
      (action.error && issue(action.error) === 'INTERNAL' ? action.variables : undefined));
  const unknown = Boolean(pending);
  const blocked = Boolean(unknown || action.isPending || reserve.isPending || cancel.isPending);
  const [coupon, setCoupon] = useState(cmd?.kind === 'buy' ? (cmd.coupon ?? '') : '');
  const check = useMutation({
    mutationFn: (input: { sku: string; coupon: string }) => api(pricePreview, session, '/quote', post(input)),
  });
  const applied =
    cmd?.kind === 'buy' && cmd.coupon
      ? cmd.expectedCents
      : check.data && check.variables?.coupon === coupon.trim() && check.variables?.sku === cmd?.item.sku
        ? check.data.price
        : null;
  const needsQuote = cmd?.kind === 'buy' && Boolean(coupon.trim()) && !applied;
  const [redeem, setRedeem] = useState('');
  const selected = cmd?.kind === 'buy' ? cmd : undefined;
  const quote = useQuery({
    queryKey: ['credit-quote', selected?.requestId, applied, coupon.trim()],
    enabled: Boolean(selected && !resuming && !admin && !blocked && !needsQuote && !selected.promoCents),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) =>
      api(
        z.object({ price: z.string(), maximum: z.string().regex(/^\d{1,19}$/) }),
        session,
        '/referrals/quote',
        { ...post({ sku: selected?.item.sku, coupon: coupon.trim() || undefined }), signal }
      ),
  });
  const due = applied ?? selected?.item.price ?? '0';
  const maxCredit = quote.data?.price === due ? quote.data.maximum : '0';
  const promoCents = selected?.promoCents ?? (redeem || undefined);
  const cash = (BigInt(due) - BigInt(promoCents ?? '0')).toString();
  const activeCoupon = applied ? coupon.trim() || undefined : undefined;
  const w = journey(lang);
  const validating = !!selected && !resuming && !unknown;
  const audit = useQuery({
    queryKey: ['preflight', selected?.requestId, activeCoupon],
    enabled: validating && !blocked,
    queryFn: ({ signal }) =>
      api(
        z.object({
          price: z.string(),
          balance: z.string(),
          days: z.number(),
          warranty: z.number(),
          instant: z.boolean(),
          hasForm: z.boolean(),
          review: z.boolean(),
          available: z.number(),
          reservable: z.boolean(),
        }),
        session,
        '/checkout/preflight',
        { ...post({ sku: selected?.item.sku, coupon: activeCoupon }), signal }
      ),
    retry: false,
    gcTime: 0,
  });
  const inspection = validating ? audit.data : undefined;
  const stale =
    inspection &&
    selected &&
    (inspection.price !== selected.item.price ||
      inspection.instant !== !!selected.item.instant ||
      inspection.hasForm !== !!selected.item.hasForm ||
      inspection.warranty !== (selected.item.warrantyDays ?? 0));
  const balance = inspection?.balance ?? data?.balance ?? '0';
  const channels = useChannels(cash);
  const online = import.meta.env.MODE !== 'demo' && channels.length > 0;
  function gap(value: string) {
    return (
      BigInt(value) -
      BigInt(held?.walletHeld && held.walletHeld !== '0' ? held.walletHeld : (data?.balance ?? '0'))
    );
  }
  const remainder =
    draft?.kind === 'buy'
      ? gap(draft.expectedCents ?? draft.item.price) - BigInt(draft.promoCents ?? '0')
      : 0n;
  const shortfall =
    cmd?.kind === 'buy' && !unknown && !needsQuote && data ? BigInt(cash) - BigInt(balance) : 0n;
  const stop =
    validating && (!inspection || !!audit.error || stale || (!inspection.reservable && shortfall > 0n));
  const estimate =
    data && !unknown && !action.isPending && !needsQuote && shortfall <= 0n && cmd && cmd.kind !== 'claim'
      ? BigInt(balance) +
        (cmd.kind === 'buy'
          ? -BigInt(cash)
          : BigInt(cmd.item.price) -
            BigInt(cmd.item.promoCents ?? '0') -
            BigInt(cmd.item.external?.cents ?? '0'))
      : null;
  function ask(next: Action) {
    reserve.reset();
    setFeedback('');
    setRedeem('');
    setCoupon(next.kind === 'buy' ? (next.coupon ?? '') : '');
    check.reset();
    action.reset();
    setCmd(next);
    dialog.current?.showModal();
  }
  const form = useRef<FormHandle>(null);
  const [full, setFull] = useState(false);
  const heldDue = held ? BigInt(held.expectedCents) - BigInt(held.promoCents ?? 0) : 0n;
  const target = held
    ? { id: held.requestId, cents: String(full || remainder <= 0n ? heldDue : remainder) }
    : undefined;
  const otherHold = Boolean(held && !resuming && shortfall > 0n);
  function submit(external = false) {
    if (!cmd || stop || action.isPending || reserve.isPending || needsQuote) return;
    const filling = cmd.kind === 'buy' && cmd.item.hasForm && !resuming && !unknown;
    if (filling && !form.current) return;
    const values = filling ? form.current?.capture() : undefined;
    if (values === false) return;
    answers.current = values;
    const submitted =
      pending ||
      (cmd.kind === 'buy'
        ? {
            ...cmd,
            promoCents,
            coupon: coupon.trim().toUpperCase() || undefined,
            expectedCents: due,
          }
        : cmd);
    if (submitted.kind === 'buy' && (shortfall > 0n || external)) {
      setFull(external);
      reserve.mutate(submitted);
      return;
    }
    setCmd(submitted);
    action.mutate(submitted, {
      onSuccess: (order) => {
        if (submitted.kind === 'buy') {
          setLatest(order.id);
        }
        dialog.current?.close();
        setFeedback('orders-title');
      },
      onError: (error) => {
        if (issue(error) === 'INTERNAL' || pendingOrder(pendingKey)) return;
        dialog.current?.close();
        setFeedback('order-error');
      },
    });
  }
  return (
    <main className="market">
      <div className="between shop-actions">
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
      {pending && (
        <article id="pending-order" role="alert" className="between">
          <div>
            <b>
              {pending.kind === 'claim' && pending.item.kind === 'card' ? t.claimCard : t[pending.kind]} ·{' '}
              {pending.item.title}
            </b>
            {pending.kind !== 'buy' && <code>{pending.item.id}</code>}
            {t.unknown}
          </div>
          <button type="button" onClick={() => dialog.current?.showModal()}>
            {t.retry}
          </button>
        </article>
      )}
      {store.isPending && <p>{t.busy}</p>}
      {store.error && <p role="alert">{t[issue(store.error)]}</p>}
      {action.error && !unknown && (
        <p id="order-error" tabIndex={-1} role="alert">
          {t[issue(action.error)]}
        </p>
      )}
      {data && !store.error && (
        <>
          <Notice>{site.data?.announcement || site.data?.brand || t.marketIntro}</Notice>
          <FilterOffers items={data.offers} t={t}>
            {(items) =>
              items.map((item) => (
                <ProductRow
                  key={item.sku}
                  item={item}
                  t={t}
                  blocked={blocked || site.data?.paused}
                  buy={() => ask({ kind: 'buy', item, requestId: crypto.randomUUID() })}
                  extra={
                    <>
                      <Favorite session={session} lang={lang} t={t} sku={item.sku} />
                      <small>
                        {supplyLabels(lang)(item.instant ? 'instant' : 'manual')} ·{' '}
                        {supplyLabels(lang)('warranty')} {item.warrantyDays} · {t.stock} {item.available}
                      </small>
                      {!item.available && <StockAlert t={t} session={session} lang={lang} sku={item.sku} />}
                    </>
                  }
                />
              ))
            }
          </FilterOffers>
          <section className="wallet-line" id="wallet">
            <span>{t.wallet}</span>
            <strong>{price(data.balance)}</strong>
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {site.data?.announcement || t.marketIntro}
            </p>
          </section>
          {site.data?.paused && <p role="alert">{t.PAUSED}</p>}
          {active && (
            <Payments
              session={session}
              lang={lang}
              t={t}
              target={resultId}
              clear={() => setReceipt('')}
              show={inspect}
            />
          )}
          {active && inspected && (
            <OrderDialog
              id={inspected}
              session={session}
              lang={lang}
              t={t}
              close={() => inspect('')}
              ask={ask}
              onSupport={onSupport}
              blocked={blocked}
            />
          )}
          <div id="funding">
            {cancel.error && <p role="alert">{t[issue(cancel.error)]}</p>}
            {draft?.kind === 'buy' && !unknown && (
              <article>
                <h2>
                  {draft.item.title} ·{' '}
                  {price(
                    (
                      BigInt(draft.expectedCents ?? draft.item.price) - BigInt(draft.promoCents ?? '0')
                    ).toString()
                  )}
                </h2>
                <p>
                  {import.meta.env.MODE === 'demo' ? t.INSUFFICIENT : t.fundNote}{' '}
                  {held && <HoldClock key={held.requestId} held={held} session={session} lang={lang} t={t} />}
                </p>
                {remainder > 0n ? (
                  <strong>
                    {t.shortfall} · {price(remainder.toString())}
                  </strong>
                ) : (
                  <button
                    id="resume-buy"
                    type="button"
                    disabled={blocked || site.data?.paused}
                    onClick={() => ask(draft)}
                  >
                    {t.continueBuy}
                  </button>
                )}
                <button
                  type="button"
                  className="plain"
                  disabled={blocked}
                  onClick={() => cancel.mutate(draft.requestId)}
                >
                  {t.cancel}
                </button>
              </article>
            )}
          </div>
          <Redeem t={t} session={session} />
          {held && remainder > 0n && remainder < heldDue && (
            <label>
              <input type="checkbox" checked={!full} onChange={(e) => setFull(!e.target.checked)} />
              {t.wallet} · {price(data.balance)}
            </label>
          )}
          {target && (
            <p id="payment-split">
              {t.wallet} · {price(String(heldDue - BigInt(target.cents)))} + {t.onlinePay} ·{' '}
              {price(target.cents)}
              <br />
              {t.routeNote}
            </p>
          )}
          {import.meta.env.MODE !== 'demo' && (
            <>
              <Topup
                key={target ? `${target.id}-${target.cents}` : 'wallet'}
                t={t}
                session={session}
                lang={lang}
                target={target}
              />
              <Usdt
                key={target ? `${target.id}-${target.cents}` : 'usdt'}
                t={t}
                session={session}
                lang={lang}
                target={target}
              />
            </>
          )}
          {!admin && active && (
            <>
              <Pricing t={t} session={session} admin={false} lang={lang} />
              <Group t={t} session={session} admin={false} lang={lang} />
            </>
          )}
          <Articles slug={slug} />
          <Assets
            due={data.due}
            onSupport={onSupport}
            admin={admin}
            t={t}
            session={session}
            lang={lang}
            onBuy={(item) => ask({ kind: 'buy', item, requestId: crypto.randomUUID() })}
          />
          <h2 id="orders-title" tabIndex={-1}>
            {t.orders}
          </h2>
          <History t={t} session={session} key={latest}>
            {(item) => (
              <article
                key={item.id}
                id={`order-${item.id}`}
                tabIndex={-1}
                className="between order"
                data-order={item.id}
                style={
                  action.data?.id === item.id
                    ? { borderColor: 'var(--blue)', scrollMarginBlock: '30vh' }
                    : undefined
                }
              >
                <div>
                  <b>{item.title}</b>
                  <small>
                    {price((BigInt(item.price) - BigInt(item.promoCents ?? '0')).toString())}{' '}
                    {item.promoCents && item.promoCents !== '0' && (
                      <>
                        + {t.promo} {price(item.promoCents)}
                      </>
                    )}{' '}
                    · {item.group_id && t.groups}{' '}
                    {item.reviewPending && item.state === 'reserved' ? t.reviewLabel : t[item.state]}
                  </small>
                  {item.pricing && <PriceLines lang={lang} t={t} info={item.pricing} net={item.price} />}
                  {item.createdAt && (
                    <small>
                      {new Date(item.createdAt).toLocaleString(lang)}
                      {item.finishedAt && <> → {new Date(item.finishedAt).toLocaleString(lang)}</>}
                    </small>
                  )}
                  {item.external && (
                    <small>
                      {item.external.provider} {price(item.external.cents)} · {t.wallet}{' '}
                      {price(
                        String(
                          BigInt(item.price) - BigInt(item.promoCents ?? '0') - BigInt(item.external.cents)
                        )
                      )}
                    </small>
                  )}
                  <code>{item.id}</code>
                  <button
                    type="button"
                    className="plain"
                    data-detail={item.id}
                    onClick={() => inspect(item.id)}
                  >
                    {w('detail')}
                  </button>
                  {item.group_id && ['forming', 'reserved'].includes(item.state) && (
                    <small>{t.groupHint}</small>
                  )}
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
        className={cmd?.kind === 'buy' ? 'detail-sheet' : undefined}
        ref={dialog}
        aria-labelledby="confirm"
        onClose={() => {
          if (!dialog.current?.open && !pending) setCmd(undefined);
        }}
        onCancel={(e) => {
          if (action.isPending || reserve.isPending) e.preventDefault();
        }}
      >
        {cmd && (
          <>
            {cmd.kind === 'buy' && (
              <section className="product-sheet paper-card">
                <div className="classic">
                  <BrandBadge icon={icon(cmd.item.title)} size="lg" />
                  <div>
                    <small>{cmd.item.category || t[cmd.item.kind]}</small>
                    <h2>{cmd.item.title}</h2>
                  </div>
                </div>
                <div className="specs">
                  <div>
                    {t.kind}
                    <strong>{t[cmd.item.kind]}</strong>
                  </div>
                  <div>
                    {supplyLabels(lang)('warranty')}
                    <strong>{cmd.item.warrantyDays ?? 0}</strong>
                  </div>
                  <div>
                    {t.stock}
                    <strong>{cmd.item.available}</strong>
                  </div>
                </div>
                <p>
                  {supplyLabels(lang)(cmd.item.instant ? 'instant' : 'manual')} ·{' '}
                  <Term days={cmd.item.serviceDays} />
                  {t.marketIntro}
                </p>
                <div>{cmd.item.description}</div>
              </section>
            )}
            <div className="detail-action">
              <h2 id="confirm">
                {cmd.kind === 'claim' && cmd.item.kind === 'card' ? t.claimCard : t[cmd.kind]} ·{' '}
                {cmd.item.title}
              </h2>
              {cmd.kind !== 'buy' && (
                <div>
                  {t.orderNumber}
                  <code id="confirm-order-id">{cmd.item.id}</code>
                </div>
              )}
              {cmd.kind === 'buy' ? (
                <>
                  {cmd.item.hasForm && !resuming && !unknown && (
                    <PurchaseForm
                      key={cmd.requestId}
                      ref={form}
                      sku={cmd.item.sku}
                      t={t}
                      session={session}
                      lang={lang}
                    />
                  )}
                  <form
                    className="inline"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!blocked && coupon.trim())
                        check.mutate({ sku: cmd.item.sku, coupon: coupon.trim() });
                    }}
                  >
                    <input
                      name="coupon"
                      value={coupon}
                      disabled={resuming || blocked || check.isPending || !!cmd.coupon || !!cmd.promoCents}
                      aria-label={t.coupon}
                      placeholder={t.couponHint}
                      maxLength={32}
                      onChange={(e) => {
                        setRedeem('');
                        setCoupon(e.target.value);
                        check.reset();
                      }}
                    />
                    <button
                      id="coupon-apply"
                      type="submit"
                      className="plain"
                      disabled={
                        !coupon.trim() ||
                        check.isPending ||
                        resuming ||
                        blocked ||
                        !!cmd.coupon ||
                        !!cmd.promoCents
                      }
                    >
                      {t.apply}
                    </button>
                  </form>
                  {cmd.promoCents ? (
                    <p>
                      {t.promo} · {price(cmd.promoCents)}
                    </p>
                  ) : (
                    !blocked &&
                    (maxCredit !== '0' || redeem) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={!!redeem}
                          onChange={(e) => setRedeem(e.currentTarget.checked ? maxCredit : '')}
                        />
                        {t.promo} · {price(redeem || maxCredit)}
                      </label>
                    )
                  )}
                  {check.error && <p role="alert">{t[issue(check.error)]}</p>}
                  {applied && !cmd.coupon && check.data ? (
                    <PriceLines t={t} lang={lang} net={due} info={check.data.pricing} />
                  ) : (
                    cmd.item.retail && (
                      <PriceLines
                        t={t}
                        lang={lang}
                        net={due}
                        info={{
                          kind: cmd.item.retail === cmd.item.price ? 'retail' : 'member',
                          retail: cmd.item.retail,
                          premium: '0',
                          discount: String(BigInt(cmd.item.price) - BigInt(due)),
                        }}
                      />
                    )
                  )}
                  <b>
                    {t.totalDue} {price(cash)}
                    <p>
                      {supplyLabels(lang)(cmd.item.instant ? 'instant' : 'manual')}
                      {!!cmd.item.warrantyDays && (
                        <>
                          {' '}
                          · {supplyLabels(lang)('warranty')} {cmd.item.warrantyDays}
                        </>
                      )}
                    </p>
                  </b>
                </>
              ) : (
                <b>
                  {cmd.kind === 'refund' && cmd.item.external && (
                    <p>
                      {cmd.item.external.provider.toUpperCase()} · {price(cmd.item.external.cents)} ·{' '}
                      {t.wallet} ·{' '}
                      {price(
                        String(
                          BigInt(cmd.item.price) -
                            BigInt(cmd.item.promoCents ?? 0) -
                            BigInt(cmd.item.external.cents)
                        )
                      )}
                    </p>
                  )}
                  {cmd.kind === 'refund' && t.refundWallet}{' '}
                  {price((BigInt(cmd.item.price) - BigInt(cmd.item.promoCents ?? '0')).toString())}{' '}
                  {cmd.item.promoCents && cmd.item.promoCents !== '0' && (
                    <>
                      + {t.promo} {price(cmd.item.promoCents)}
                    </>
                  )}
                </b>
              )}
              {validating && (
                <section id="preflight">
                  <b>{w('preflight')}</b>
                  {audit.error || stale ? (
                    <p role="alert">
                      {audit.error ? t[issue(audit.error)] : t.STALE}{' '}
                      <button
                        type="button"
                        onClick={() => {
                          if (stale) {
                            dialog.current?.close();
                            void refresh();
                          } else void audit.refetch();
                        }}
                      >
                        {t.refresh}
                      </button>
                    </p>
                  ) : !inspection ? (
                    <p>{t.busy}</p>
                  ) : (
                    <>
                      <small>
                        {t.stock} {inspection.available} · {t.wallet} {price(balance)}{' '}
                        {inspection.days > 0 && <Term days={inspection.days} />}
                      </small>
                      <small>{[t.redeem, ...(inspection.reservable ? channels : [])].join(' · ')}</small>
                      {!inspection.reservable && <p>{w('limited')}</p>}
                      {inspection.review && <p>{t.reviewLabel}</p>}
                    </>
                  )}
                </section>
              )}
              {estimate !== null && estimate >= 0n && estimate <= MAX_CENTS && (
                <p id="wallet-estimate">
                  {t.afterBalance} · {price(estimate.toString())}
                </p>
              )}
              {reserve.error && <p role="alert">{t[issue(reserve.error)]}</p>}
              <p>
                {cmd.kind === 'buy'
                  ? cmd.item.instant
                    ? null
                    : t.purchaseNote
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
                  {import.meta.env.MODE === 'demo' ? t.INSUFFICIENT : t.fundNote}
                </p>
              )}
              {otherHold && (
                <button
                  type="button"
                  onClick={() => {
                    dialog.current?.close();
                    document.getElementById('funding')?.scrollIntoView({ block: 'center' });
                  }}
                >
                  {t.finishHold}
                </button>
              )}
              {unknown && <p role="alert">{t.unknown}</p>}
              <div className="buttons">
                <button
                  type="button"
                  className="plain"
                  disabled={action.isPending || reserve.isPending}
                  onClick={() => dialog.current?.close()}
                >
                  {unknown ? t.hide : t.cancel}
                </button>
                {cmd.kind === 'buy' &&
                  !unknown &&
                  !held &&
                  online &&
                  inspection?.reservable &&
                  shortfall <= 0n && (
                    <button
                      type="button"
                      className="plain"
                      disabled={stop || blocked || needsQuote || site.data?.paused}
                      onClick={() => submit(true)}
                    >
                      {t.onlinePay}
                    </button>
                  )}
                <button
                  type="button"
                  disabled={
                    action.isPending ||
                    reserve.isPending ||
                    stop ||
                    (import.meta.env.MODE === 'demo' && shortfall > 0n) ||
                    otherHold ||
                    needsQuote ||
                    (!unknown && cmd.kind === 'buy' && site.data?.paused)
                  }
                  onClick={() => submit()}
                >
                  {action.isPending || reserve.isPending
                    ? t.busy
                    : shortfall > 0n
                      ? import.meta.env.MODE === 'demo'
                        ? t.INSUFFICIENT
                        : t.fund
                      : unknown
                        ? t.retry
                        : cmd.kind === 'claim' && cmd.item.kind === 'card'
                          ? t.claimCard
                          : t[cmd.kind]}
                </button>
              </div>
            </div>
          </>
        )}
      </dialog>
    </main>
  );
}
