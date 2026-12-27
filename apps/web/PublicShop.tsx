import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { catalog, type Offer } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import { Articles } from './Content';
import type { Text } from './fields';
import { api } from './shop';

type Visible = Offer & { description?: string; category?: string };
const published = catalog.shape.offers.element.extend({ description: z.string(), category: z.string() });
const content = z.object({
  slug: z.string(),
  paused: z.boolean(),
  brand: z.string(),
  announcement: z.string(),
  offers: z.array(published),
});
export function useStorefront(slug: string) {
  return useQuery({
    queryKey: ['public', slug],
    enabled: /^[a-z0-9][a-z0-9-]{0,47}$/.test(slug),
    queryFn: ({ signal }) => api(content, '', `/shops/${slug}`, { signal }),
    retry: false,
  });
}

export function FilterOffers({
  items: source,
  t,
  children,
}: {
  items: Visible[];
  t: Text;
  children: (items: Visible[]) => ReactNode;
}) {
  const lang = document.documentElement.lang;
  const items = source.map((item) => ({
    ...item,
    ...item.translations?.[lang as keyof NonNullable<typeof item.translations>],
  }));
  const [find, setFind] = useState('');
  const [category, setCategory] = useState('');
  const categories = [...new Set(items.map((i) => i.category ?? '').filter(Boolean))].sort();
  const selected = categories.includes(category) ? category : '';
  const needle = find.trim().toLowerCase();
  const filtered = items.filter(
    (i) =>
      (!selected || selected === i.category) &&
      [i.title, i.category, i.description].some((v) => v?.toLowerCase().includes(needle))
  );
  return (
    <>
      {(items.length > 1 || categories.length > 0 || find) && (
        <input
          type="search"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          placeholder={t.search}
          aria-label={t.search}
          maxLength={128}
        />
      )}
      {categories.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBlock: 12 }}>
          {['', ...categories].map((c) => (
            <button
              key={c}
              type="button"
              style={{ maxWidth: '100%', overflowWrap: 'anywhere' }}
              className={selected === c ? '' : 'plain'}
              aria-pressed={selected === c}
              onClick={() => setCategory(c)}
            >
              {c || t.offers}
            </button>
          ))}
        </div>
      )}
      {filtered.length ? children(filtered) : <p>{t.empty}</p>}
    </>
  );
}

export function PublicShop({ slug, t }: { slug: string; t: Text }) {
  const { data, error } = useStorefront(slug);
  if (error || !data) return null;
  return (
    <section aria-label={t.offers}>
      {data.paused && <p role="alert">{t.PAUSED}</p>}
      {data.brand && <h2 style={{ overflowWrap: 'anywhere' }}>{data.brand}</h2>}
      {data.announcement && (
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.announcement}</p>
      )}
      <Articles slug={slug} />
      <h2>{t.offers}</h2>
      <FilterOffers items={data.offers} t={t}>
        {(items) =>
          items.map((item) => (
            <article key={item.sku}>
              <div className="between">
                <b>{item.title}</b>
                <strong>¥{formatCny(BigInt(item.price))}</strong>
              </div>
              {item.description && <div style={{ whiteSpace: 'pre-wrap' }}>{item.description}</div>}
              <small>{item.available ? `${t.stock} · ${item.available}` : t.SOLD_OUT}</small>
            </article>
          ))
        }
      </FilterOffers>
    </section>
  );
}
