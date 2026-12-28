import { ShoppingCart } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '../i18n';
import { cartText } from '../i18n/cart';
import { cartItems, cartKey, readCart, subscribeCart, updateCart } from '../lib/cart';
import { toast } from '../lib/toast';
import type { BootstrapPayload, Product, UserProfile } from '../types';

export type CartProps = { user: UserProfile | null; bootstrap: BootstrapPayload | null };
export function useCart({ user, bootstrap }: CartProps) {
  const slug = bootstrap?.tenant.slug;
  const key = cartKey(slug, user);
  const raw = useSyncExternalStore(subscribeCart, () => readCart(key));
  const rows = useMemo(() => cartItems(raw), [raw]);
  return { slug, key, rows };
}
export function CartLink({ product, ...props }: CartProps & { product?: Product }) {
  const { locale } = useI18n(),
    t = cartText[locale];
  const { key, rows, slug } = useCart(props);
  if (!key) return null;
  const add =
    product &&
    product.available_stock > 0 &&
    !product.allow_card_selection &&
    (!product.require_login || props.user) &&
    !rows.some((r) => r.sku === product.slug);
  return (
    <div className="flex flex-wrap items-center gap-2" data-cart-entry>
      {product && add && (
        <button
          type="button"
          className="acct-btn-secondary"
          data-cart-add
          onClick={() => {
            if (updateCart(key, product.slug, 'add')) toast.success(t.added);
            else toast.error(t.fail);
          }}
        >
          {t.add}
        </button>
      )}
      <Link
        to={`/cart?shop=${slug}`}
        className="inline-flex items-center gap-1.5 py-2 px-3 rounded-full text-xs font-semibold bg-[var(--accent-soft)] text-[var(--accent)] no-underline"
      >
        <ShoppingCart className="size-4" aria-hidden="true" />
        {t.title}
        <span className="font-mono-num">{rows.length}</span>
      </Link>
    </div>
  );
}
