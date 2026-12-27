import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { catalog, type Offer } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import { Articles } from './Content';
import { FxPrice, FxProvider } from './Fx';
import type { Text } from './fields';
import { findOffer } from './find';
import { Term } from './Seats';
import { api } from './shop';

type Visible = Offer & { options?: ReactNode };
const selectorStyle = {
  background: '#fff',
  color: '#1a253f',
  border: '1px solid #cad3e4',
  borderRadius: 8,
  padding: 8,
  maxWidth: '100%',
};
const filters: Record<string, string[]> = {
  'zh-CN': ['精选', '仅有货', '全部类型', '推荐顺序', '价格从低到高', '价格从高到低', '规格', '清除筛选'],
  'zh-TW': ['精選', '僅有貨', '所有類型', '推薦順序', '價格由低至高', '價格由高至低', '規格', '清除篩選'],
  en: [
    'Featured',
    'In stock',
    'All types',
    'Recommended',
    'Price: low to high',
    'Price: high to low',
    'Variant',
    'Clear filters',
  ],
  ja: [
    'おすすめ',
    '在庫あり',
    '全種類',
    'おすすめ順',
    '価格が安い順',
    '価格が高い順',
    '仕様',
    '絞り込みを解除',
  ],
  ko: ['추천', '재고 있음', '모든 유형', '추천 순', '낮은 가격 순', '높은 가격 순', '옵션', '필터 초기화'],
};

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
  const [featuredLabel, stockLabel, all, recommended, asc, desc, variant, clear] =
    filters[lang] ?? filters.en;
  const [stock, setStock] = useState(false);
  const [featured, setFeatured] = useState(false);
  const [kind, setKind] = useState('');
  const [sort, setSort] = useState('');
  const [picked, pick] = useState<Record<string, string>>({});
  const [find, setFind] = useState('');
  const [category, setCategory] = useState('');
  const categories = [...new Set(items.map((i) => i.category ?? '').filter(Boolean))].sort();
  const selected = categories.includes(category) ? category : '';
  const matches = findOffer(find);
  const filtered = items.filter(
    (i) =>
      (!selected || selected === i.category) &&
      (!stock || i.available > 0) &&
      (!featured || i.featured) &&
      (!kind || kind === i.kind) &&
      matches(i)
  );
  const groups = new Map<string, Offer[]>();
  for (const item of filtered) {
    const key = item.family ? `family:${item.family}` : `sku:${item.sku}`;
    const current = groups.get(key);
    if (current) current.push(item);
    else groups.set(key, [item]);
  }
  const ordered: Visible[] = [];
  for (const [key, options] of groups) {
    const item =
      options.find((o) => o.sku === picked[key]) ?? options.find((o) => o.available > 0) ?? options[0];
    const selector =
      item.family || item.featured ? (
        <div style={{ marginBlock: 10, overflowWrap: 'anywhere' }}>
          {item.featured && <strong style={{ color: '#3154ba' }}>★ {featuredLabel} </strong>}
          {item.family && (
            <label>
              {item.family} · {variant}
              <select
                style={{
                  display: 'block',
                  width: '100%',
                  border: '1px solid #cad3e4',
                  padding: 8,
                  borderRadius: 8,
                  marginTop: 6,
                }}
                value={item.sku}
                onChange={(e) => pick({ ...picked, [key]: e.target.value })}
              >
                {options.map((o) => (
                  <option key={o.sku} value={o.sku}>
                    {o.variant} · ¥{formatCny(BigInt(o.price))}
                    {!o.available ? ` · ${t.SOLD_OUT}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      ) : null;
    ordered.push({ ...item, options: selector });
  }
  if (sort)
    ordered.sort((a, b) => {
      const left = BigInt(a.price),
        right = BigInt(b.price);
      if (left === right) return 0;
      return left < right === (sort === 'asc') ? -1 : 1;
    });
  return (
    <FxProvider lang={lang}>
      {(items.length > 1 || categories.length > 0 || find) && (
        <input
          type="search"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          placeholder={t.findOffer}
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
      {(items.length > 1 || kind || stock || featured || sort) && (
        <div className="inline" style={{ marginBlock: 12, flexWrap: 'wrap' }}>
          <select
            style={selectorStyle}
            aria-label={t.kind}
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="">{all}</option>
            <option value="card">{t.card}</option>
            <option value="license">{t.license}</option>
          </select>
          <select
            style={selectorStyle}
            aria-label={recommended}
            value={sort}
            onChange={(e) => setSort(e.target.value)}
          >
            <option value="">{recommended}</option>
            <option value="asc">{asc}</option>
            <option value="desc">{desc}</option>
          </select>
          <button
            type="button"
            className={stock ? '' : 'plain'}
            aria-pressed={stock}
            onClick={() => setStock(!stock)}
          >
            {stockLabel}
          </button>
          {(featured || items.some((i) => i.featured)) && (
            <button
              type="button"
              className={featured ? '' : 'plain'}
              aria-pressed={featured}
              onClick={() => setFeatured(!featured)}
            >
              ★ {featuredLabel}
            </button>
          )}
        </div>
      )}
      {(find || kind || selected || featured || stock || sort) && (
        <button
          type="button"
          className="plain"
          onClick={() => {
            setFind('');
            setKind('');
            setCategory('');
            setFeatured(false);
            setStock(false);
            setSort('');
          }}
        >
          {clear}
        </button>
      )}
      {ordered.length ? children(ordered) : <p>{t.empty}</p>}
    </FxProvider>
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
                <strong>
                  ¥{formatCny(BigInt(item.price))}
                  <FxPrice cents={item.price} />
                </strong>
              </div>
              {item.options}
              <Term days={item.serviceDays} />
              {item.description && <div style={{ whiteSpace: 'pre-wrap' }}>{item.description}</div>}
              <small>{item.available ? `${t.stock} · ${item.available}` : t.SOLD_OUT}</small>
            </article>
          ))
        }
      </FilterOffers>
    </section>
  );
}
