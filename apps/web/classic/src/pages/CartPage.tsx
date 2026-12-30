import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { CartGroup } from '../../../../../packages/contracts/payment-policy';
import { resolveLocalizedField } from '../../shared/domain/i18n';
import { cartStatus, cartToken, checkoutPlan, payWalletCart } from '../api/cart';
import { cancelPayment, directMethods, methods, resumeCheckout, startCart } from '../api/direct-payment';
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
import { type CartItem, markCartPending, updateCart } from '../lib/cart';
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
    if (same() && user && selected.length) await plan.refetch();
    if (same() && user && rows.length > 1) await channels.refetch();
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
    const available = product && product.available_stock > 0 && (!!user || !product.require_login);
    return {
      row,
      sale,
      title,
      price,
      available,
      instant: product?.delivery_type === 'auto',
      pick: product?.allow_card_selection,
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
  const [omitted, setOmitted] = useState<{ key: string; skus: string[] }>({ key, skus: [] });
  const excluded = omitted.key === key ? omitted.skus : [];
  const candidates = lines.filter((l) => l.available && !l.row.requestId);
  const checked = candidates.filter((l) => !excluded.includes(l.row.sku));
  const selected = checked.filter((l) => !l.pick).map((l) => l.row.sku);
  const plan = useQuery({
    queryKey: ['cart-plan', key, selected],
    queryFn: ({ signal }) => checkoutPlan(selected, signal),
    enabled: !!user && selected.length > 0 && !busy,
    gcTime: 0,
    retry: false,
  });
  const hasPending = rows.some((r) => !!r.requestId);
  const lookup = new Map(checked.map((l) => [l.row.sku, l]));
  function matching(group: CartGroup) {
    return group.items.every((item) => {
      const line = lookup.get(item.sku);
      return (
        !!line &&
        line.group === (group.collector ?? 'self') &&
        line.instant === item.instant &&
        Math.round((line.price ?? 0) * 100) === Number(item.price)
      );
    });
  }
  function sum(combined: typeof lines) {
    return combined.reduce((s, r) => s + Math.round((r.price ?? 0) * 100), 0);
  }
  const stale =
    plan.data &&
    (plan.data.some((g) => !matching(g)) || plan.data.flatMap((g) => g.items).length !== selected.length);
  const payingDisabled =
    loading || hasPending || !!stale || plan.isFetching || products.isError || plan.isError;
  const groupsToPay =
    plan.data?.filter((g) => g.items.length > 1 && (!g.collector || g.channels.some((c) => !c.reason))) ?? [];
  function options(group: CartGroup) {
    // 平台代收使用商品签约的支付渠道，不依赖分店是否自己配置该渠道。
    const list =
      cartHost.checkout?.methods ??
      (group.collector ? [{ id: 'alipay', name: methods.alipay, enabled: 1 }] : (channels.data ?? []));
    return list
      .filter(
        (m) =>
          m.enabled &&
          (!group.collector ||
            !cartHost.checkout?.collectorMethods ||
            cartHost.checkout.collectorMethods.includes(m.id))
      )
      .flatMap((m) => {
        const provider =
          cartHost.checkout?.protocol?.(m.id) ?? (cartHost.checkout?.channel(m.id) ?? m.id).split('_')[0];
        const rule = group.channels.find((c) => c.provider === provider);
        return rule ? [{ ...m, reason: rule.reason }] : [];
      });
  }
  async function merge(group: CartGroup, method?: { id: string; name: string }) {
    if (!user || !matching(group) || running.current || payingDisabled || !same()) return;
    const combined = checked.filter((l) => group.items.some((i) => i.sku === l.row.sku));
    const total = sum(combined),
      label = method ? `${method.name} · ${t.combine}` : t.merge;
    running.current = true;
    const items = group.items.map((i) => ({
      sku: i.sku,
      expectedCents: i.price,
      instant: i.instant,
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
      if (!markCartPending(key, items)) throw new Error('STALE');
      if (method) {
        const result = await startCart(session(), items, method.id, group.collector ?? undefined);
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
      {(error || products.isError || statuses.isError || plan.isError || channels.isError) && (
        <p role="alert" className="text-[var(--danger)]">
          {t.retry}
        </p>
      )}
      {loading ? <p role="status">{t.checking}</p> : released && <p role="status">{t.again}</p>}
      {!rows.length && !loading && <p className="paper-card rounded-2xl p-8 text-center">{t.empty}</p>}
      {user && rows.length > 1 && candidates.length > 0 && (
        <section className="paper-card rounded-2xl p-4 sm:p-6 space-y-3" data-cart-plan>
          <div className="flex flex-wrap justify-between items-center gap-3">
            <label className="inline-flex gap-2 items-center cursor-pointer">
              <input
                type="checkbox"
                className="size-4 accent-[var(--accent)]"
                disabled={busy}
                checked={checked.length === candidates.length}
                onChange={(e) =>
                  setOmitted({ key, skus: e.target.checked ? [] : candidates.map((c) => c.row.sku) })
                }
              />
              {t.selectAll}
            </label>
            <span aria-live="polite">
              {t.selected} · {checked.length} ·{' '}
              <strong className="font-mono-num">{formatMoneyFixed(sum(checked) / 100)}</strong>
            </span>
          </div>
          {hasPending && (
            <p role="status" style={muted}>
              {t.pendingFirst}
            </p>
          )}
          {plan.isFetching ? (
            <p role="status">{t.checking}</p>
          ) : stale ? (
            <p role="alert">{t.stale}</p>
          ) : (
            groupsToPay.map((group, index) => {
              const rows = group.items.flatMap((i) => {
                const line = lookup.get(i.sku);
                return line ? [line] : [];
              });
              const total = sum(rows);
              const choices = options(group);
              const low = !group.collector && Math.round(user.balance * 100) < total;
              return (
                <div
                  key={group.items[0].sku}
                  className="space-y-2 border-t border-[var(--border-color)] pt-3"
                  data-cart-payment
                >
                  <h2 className="font-semibold break-words">
                    {t.group} {index + 1} · {rows[0]?.payee} · {formatMoneyFixed(total / 100)}
                  </h2>
                  <p className="text-xs break-words">{rows.map((l) => l.title).join(' · ')}</p>
                  {group.reason && (
                    <p className="text-xs" style={muted}>
                      {t[group.reason]}
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {!group.collector && (
                      <button
                        type="button"
                        className={primary}
                        disabled={payingDisabled || low}
                        onClick={() => void merge(group)}
                      >
                        {t.merge} · {formatMoneyFixed(total / 100)}
                      </button>
                    )}
                    {choices
                      .filter((m) => !m.reason)
                      .map((m) => (
                        <button
                          type="button"
                          key={m.id}
                          className="acct-btn-secondary"
                          disabled={payingDisabled}
                          onClick={() => void merge(group, m)}
                        >
                          {m.name} · {t.combine} · {formatMoneyFixed(total / 100)}
                        </button>
                      ))}
                  </div>
                  {low && (
                    <p className="text-xs" style={muted}>
                      {t.walletLow}
                    </p>
                  )}
                  {choices.some((m) => m.reason) && (
                    <details className="text-xs" style={muted}>
                      <summary className="cursor-pointer">{t.options}</summary>
                      {choices.map(
                        (m) =>
                          m.reason && (
                            <p key={m.id} className="pt-1">
                              {m.name} · {t[m.reason]}
                            </p>
                          )
                      )}
                    </details>
                  )}
                </div>
              );
            })
          )}
        </section>
      )}
      {!user && rows.length > 1 && <p style={muted}>{t.guest}</p>}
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
          {items.map(({ row, sale, title, price, available, pick }) => {
            const itemGroup = plan.data?.find((g) => g.items.some((i) => i.sku === row.sku));
            const reason = pick ? 'pick' : itemGroup && !groupsToPay.includes(itemGroup) && itemGroup.reason;
            return (
              <article
                data-cart-sku={row.sku}
                key={row.sku}
                className="flex flex-wrap gap-3 items-center pt-4 border-t border-[var(--border-color)]"
              >
                {user && available && !row.requestId && rows.length > 1 && (
                  <input
                    type="checkbox"
                    aria-label={`${t.selected} · ${title}`}
                    disabled={busy}
                    className="size-4 accent-[var(--accent)]"
                    checked={!excluded.includes(row.sku)}
                    onChange={(e) =>
                      setOmitted({
                        key,
                        skus: e.target.checked
                          ? excluded.filter((s) => s !== row.sku)
                          : [...excluded, row.sku],
                      })
                    }
                  />
                )}
                <div className="grow basis-52 min-w-0 space-y-1">
                  <h3 className="break-words font-semibold">{title}</h3>
                  {reason && !row.requestId && (
                    <p className="text-xs" style={muted}>
                      {t[reason]}
                    </p>
                  )}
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
                  {sale?.cartHead &&
                  sale.cartHead !== row.requestId &&
                  rows.some((r) => r.requestId === sale.cartHead) ? (
                    <span style={muted}>{t.combine}</span>
                  ) : sale ? (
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
            );
          })}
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
