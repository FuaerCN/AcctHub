import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { resolveLocalizedField } from '../../shared/domain/i18n';
import { cartStatus, cartToken, payWalletCart } from '../api/cart';
import { cancelPayment, directMethods, resumeCheckout, startCart } from '../api/direct-payment';
import { getAuthScope, getCurrentHostScope } from '../api/http';
import { session } from '../api/orders.api';
import { yuan } from '../api/platform';
import { type CartProps, useCart } from '../components/CartLink';
import { openConfirm } from '../components/ConfirmDialog';
import { readCheckoutProof, saveCheckoutProof } from '../features/storefront/checkout-proof';
import { host as cartHost } from '../host';
import { useI18n } from '../i18n';
import { cartText } from '../i18n/cart';
import { collectionText } from '../i18n/collection';
import { type CartItem, updateCart } from '../lib/cart';
import { useDisplayCurrency } from '../lib/currency';
import { useProductsQuery } from '../queries/storefront.queries';
import type { PaymentIntentInfo } from '../types';

const Cashier = lazy(() =>
  import('../components/AsyncCashierModal').then((m) => ({ default: m.AsyncCashierModal }))
);
const muted = { color: 'var(--ink-muted)' };
const primary =
  'px-4 py-2 rounded-xl text-xs font-semibold no-underline text-[var(--bg-canvas-light)] bg-[var(--accent)] hover:bg-[var(--accent-hover)]';

export function CartPage({ user, bootstrap, onPaid }: CartProps & { onPaid: () => void }) {
  const { locale, messages } = useI18n(),
    t = cartText[locale],
    parties = collectionText[locale];
  const { formatMoneyFixed } = useDisplayCurrency();
  const { slug, key, rows } = useCart({ user, bootstrap });
  const shop = bootstrap?.tenant.brandName || parties.own;
  const scope = getAuthScope();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [released, setReleased] = useState(false);
  const [cashier, setCashier] = useState<{ intent: PaymentIntentInfo; guestToken?: string }>();
  const running = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const same = () => mounted.current && scope === getAuthScope();
  const products = useProductsQuery({ category: 'all' });
  const channels = useQuery({
    queryKey: ['cart-methods', key],
    enabled: !!user && rows.length > 1,
    retry: false,
    queryFn: async () => cartHost.checkout?.methods ?? (await directMethods(session())),
  });
  const statuses = useQuery({
    queryKey: ['cart', key, rows.map((row) => row.requestId).filter(Boolean)],
    queryFn: ({ signal }) => cartStatus(!!user, slug ?? '', rows, signal),
    enabled: !busy && !!slug && rows.some((row) => row.requestId),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  useEffect(() => {
    if (statuses.isFetching || !statuses.data) return;
    for (const row of rows) {
      const id = row.requestId;
      if (!id) continue;
      const result = statuses.data.get(id);
      if (!result || result.state === 'pending' || result.state === 'unknown') continue;
      const completed = result.state === 'paid';
      if (!updateCart(key, row.sku, completed ? 'paid' : 'release', id)) {
        setError(true);
        continue;
      }
      // 未建单时保留原幂等凭据。只清除已确认完成或取消的那笔。
      if (result.state !== 'missing') {
        const proofKey = `accthub.checkout.${getCurrentHostScope()}.${key}.${row.sku}`;
        if (readCheckoutProof(proofKey)?.idempotency_key === `ord_${id}`) saveCheckoutProof(proofKey, null);
      }
      if (result.state === 'release') setReleased(true);
    }
  }, [key, rows, statuses.data, statuses.isFetching]);
  const loading = busy || statuses.isFetching || products.isFetching;
  async function refresh() {
    setError(false);
    setReleased(false);
    if (rows.some((r) => r.requestId)) await statuses.refetch();
    if (same()) await products.refetch();
  }
  async function act(row: CartItem, cancel = false) {
    if (!slug || !row.requestId || running.current || !same() || loading) return;
    running.current = true;
    setBusy(true);
    setError(false);
    try {
      if (
        cancel &&
        (!(await openConfirm({
          title: t.cancel,
          description: t.confirm,
          detail: row.requestId,
          confirmLabel: t.cancel,
          tone: 'danger',
        })) ||
          !same())
      )
        return;
      const token = cartToken(!!user, slug, row);
      if (cancel) {
        await cancelPayment(token, row.requestId);
        if (same()) await refresh();
      } else {
        const status = statuses.data?.get(row.requestId);
        const pending = await resumeCheckout(
          token,
          status?.state === 'pending' ? (status.sale.cartHead ?? row.requestId) : row.requestId
        );
        if (!pending?.payment_intent) throw new Error('NOT_FOUND');
        if (same()) setCashier({ intent: pending.payment_intent, guestToken: user ? undefined : token });
      }
    } catch {
      if (same()) {
        setError(true);
        void statuses.refetch();
      }
    } finally {
      running.current = false;
      if (same()) setBusy(false);
    }
  }
  const lines = rows.map((row) => {
    const product = products.data?.items.find((p) => p.slug === row.sku);
    const status = row.requestId ? statuses.data?.get(row.requestId) : undefined;
    const sale = status?.state === 'pending' ? status.sale : undefined;
    const unknown = !!row.requestId && !sale;
    const collector = sale ? sale.collector : product?.collector;
    const title =
      sale?.title ??
      (product
        ? resolveLocalizedField({
            locale,
            baseZh: product.title,
            legacyEn: product.title_en,
            translationsJson: product.translations_json,
            field: 'title',
          })
        : row.sku);
    const price = sale ? yuan(sale.price) : product?.price;
    const available =
      product &&
      product.available_stock > 0 &&
      !product.allow_card_selection &&
      (!!user || !product.require_login);
    return {
      row,
      sale,
      title,
      price,
      available,
      instant: product?.delivery_type === 'auto',
      simple: !!product && !product.hasForm && !product.custom_fields?.length,
      group: unknown || (!sale && !product) ? 'unknown' : (collector?.id ?? 'self'),
      payee: collector?.name || shop,
    };
  });
  const groups = new Map<string, typeof lines>();
  for (const line of lines) {
    const group = groups.get(line.group) ?? [];
    group.push(line);
    groups.set(line.group, group);
  }
  function eligible(combined: typeof lines) {
    return (
      user &&
      combined.length >= 2 &&
      combined.length <= 10 &&
      combined.every((r) => r.simple && r.available && r.price && !r.row.requestId)
    );
  }
  function sum(combined: typeof lines) {
    return combined.reduce((s, r) => s + Math.round((r.price ?? 0) * 100), 0);
  }
  async function merge(combined: typeof lines, method?: { id: string; name: string }) {
    const canMerge = eligible(combined),
      total = sum(combined),
      label = method ? `${method.name} · ${t.combine}` : t.merge;
    if (!canMerge || running.current || loading) return;
    running.current = true;
    const items = combined.map(({ row, price, instant }) => ({
      sku: row.sku,
      expectedCents: String(Math.round((price ?? 0) * 100)),
      instant,
      requestId: crypto.randomUUID(),
    }));
    try {
      if (
        !(await openConfirm({
          title: label,
          description: method ? t.external : t.hint,
          detail: `${combined.map((r) => r.title).join(' · ')} · ${formatMoneyFixed(total / 100)}`,
          confirmLabel: label,
        })) ||
        !same()
      )
        return;
      setBusy(true);
      setError(false);
      for (const item of items)
        if (!updateCart(key, item.sku, 'pending', item.requestId)) throw new Error('STALE');
      if (method) {
        const result = await startCart(
          session(),
          items,
          method.id,
          combined[0].group === 'self' ? undefined : combined[0].group
        );
        if (!result.payment_intent) throw new Error('CONFLICT');
        if (same()) setCashier({ intent: result.payment_intent });
        return;
      }
      await payWalletCart(items);
      if (!same()) return;
      for (const item of items) updateCart(key, item.sku, 'paid', item.requestId);
      onPaid();
    } catch {
      if (same()) setError(true);
    } finally {
      running.current = false;
      if (same()) setBusy(false);
    }
  }
  const close = () => {
    setCashier(undefined);
    void refresh();
  };
  return (
    <main className="max-w-4xl mx-auto py-6 px-4 sm:py-10 space-y-5 text-sm" data-cart>
      <header className="flex flex-wrap gap-3 justify-between items-center">
        <h1 className="font-editorial text-3xl font-semibold">
          {t.title} · {rows.length}
        </h1>
        <div className="flex flex-wrap items-center gap-3 text-xs font-medium">
          <Link to={`/?shop=${slug}`}>{messages.backToCatalog}</Link>
          <Link to={`/orders?shop=${slug}`}>{t.orders}</Link>
          <button
            type="button"
            className="acct-btn-secondary"
            disabled={loading}
            onClick={() => void refresh()}
          >
            {t.refresh}
          </button>
        </div>
      </header>
      <p className="leading-relaxed">
        {t.hint} <span style={muted}>{t.scope}</span>
      </p>
      {(error || products.isError || statuses.isError) && (
        <p role="alert" className="text-[var(--danger)]">
          {t.retry}
        </p>
      )}
      {loading ? <p role="status">{t.checking}</p> : released && <p role="status">{t.again}</p>}
      {!rows.length && !loading && <p className="paper-card rounded-2xl p-8 text-center">{t.empty}</p>}
      {[...groups].map(([group, items]) => (
        <section
          className="paper-card rounded-2xl p-4 sm:p-6 space-y-3"
          key={group}
          data-cart-collector={group}
        >
          <div className="space-y-1 break-words">
            <h2 className="font-editorial text-lg font-semibold">
              {parties.collector} · {group === 'unknown' ? t.unknown : items[0].payee}
            </h2>
            <p className="text-xs" style={muted}>
              {parties.seller} · {shop}
            </p>
            {group !== 'unknown' && group !== 'self' && (
              <p className="text-xs" style={muted}>
                {parties.channel}
              </p>
            )}
          </div>
          {eligible(items) && (
            <div className="flex flex-wrap gap-2">
              {group === 'self' && (
                <button
                  type="button"
                  className={primary}
                  disabled={loading}
                  onClick={() => void merge(items)}
                >
                  {t.merge} · {formatMoneyFixed(sum(items) / 100)}
                </button>
              )}
              {items.every((i) => i.instant) &&
                channels.data
                  ?.filter((m) => {
                    const id = cartHost.checkout?.channel(m.id) ?? m.id;
                    return (
                      m.enabled &&
                      (group === 'self'
                        ? id === 'alipay' || (id === 'stripe' && sum(items) >= 500)
                        : id === 'alipay' &&
                          (!cartHost.checkout || cartHost.checkout.collectorMethods?.includes(m.id)) &&
                          items.every((i) =>
                            products.data?.items
                              .find((p) => p.slug === i.row.sku)
                              ?.collector?.providers?.includes('alipay')
                          ))
                    );
                  })
                  .map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="acct-btn-secondary"
                      disabled={loading}
                      onClick={() => void merge(items, m)}
                    >
                      {m.name} · {t.combine} · {formatMoneyFixed(sum(items) / 100)}
                    </button>
                  ))}
            </div>
          )}
          {items.map(({ row, sale, title, price, available }) => (
            <article
              data-cart-sku={row.sku}
              key={row.sku}
              className="flex flex-wrap gap-3 items-center pt-4 border-t border-[var(--border-color)]"
            >
              <div className="grow basis-52 min-w-0 space-y-1">
                <h3 className="break-words font-semibold">{title}</h3>
                {row.requestId && (
                  <p className="text-xs break-all font-mono-num" style={muted}>
                    {row.requestId}
                  </p>
                )}
                {sale && <span className="text-xs text-[var(--warning)]">{t.pending}</span>}
              </div>
              {price != null && group !== 'unknown' && (
                <strong className="font-mono-num">{formatMoneyFixed(price)}</strong>
              )}
              <div className="flex flex-wrap gap-2 items-center text-xs">
                {sale ? (
                  <>
                    {sale.payments.length > 0 && (
                      <button
                        type="button"
                        className="acct-btn-primary"
                        disabled={loading}
                        onClick={() => void act(row)}
                      >
                        {t.pay}
                      </button>
                    )}
                    <button
                      type="button"
                      className="acct-btn-secondary"
                      disabled={loading}
                      onClick={() => void act(row, true)}
                    >
                      {t.cancel}
                    </button>
                  </>
                ) : row.requestId ? (
                  !loading && <span role="alert">{t.retry}</span>
                ) : (
                  <>
                    {available && !products.isError ? (
                      <Link data-cart-checkout to={`/item/${row.sku}?shop=${slug}`} className={primary}>
                        {t.checkout}
                      </Link>
                    ) : (
                      !loading && <span style={muted}>{t.unavailable}</span>
                    )}
                    <button
                      type="button"
                      className="acct-btn-secondary"
                      disabled={loading}
                      onClick={() => {
                        if (!updateCart(key, row.sku, 'remove')) setError(true);
                      }}
                    >
                      {t.remove}
                    </button>
                  </>
                )}
              </div>
            </article>
          ))}
        </section>
      ))}
      {cashier && (
        <Suspense fallback={null}>
          <Cashier
            {...cashier}
            onClose={close}
            onPaid={() => {
              close();
              onPaid();
            }}
          />
        </Suspense>
      )}
    </main>
  );
}
