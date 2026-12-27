import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { z } from 'zod';
import { catalog, type Offer } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import { Articles } from './Content';
import { FxPrice, FxProvider } from './Fx';
import type { Text } from './fields';
import { findOffer, paths } from './find';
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
const discovery: Record<string, string[]> = {
  'zh-CN': [
    '卡片',
    '列表',
    '本地选品',
    '例如「帮我找 办公 预算 50 元 有货」。可继续输入关键词或「库存至少 2」逐步筛选。只检索当前目录。',
    '添加条件',
    '匹配规格数',
    '有货最低价',
    '移除条件',
    '标签',
    '分类路径',
  ],
  'zh-TW': [
    '卡片',
    '清單',
    '本機選品',
    '例如「幫我找 辦公 預算 50 元 有貨」。繼續輸入關鍵詞或「庫存至少 2」逐步篩選。只搜尋目前目錄。',
    '新增條件',
    '符合規格數',
    '有貨最低價',
    '移除條件',
    '標籤',
    '分類路徑',
  ],
  en: [
    'Cards',
    'List',
    'Local product finder',
    'Try “Show me Office budget 50 in stock”. Add keywords or “stock >= 2” to narrow the current catalog.',
    'Add filter',
    'Matching options',
    'Lowest in-stock price',
    'Remove filter',
    'Tags',
    'Category path',
  ],
  ja: [
    'カード',
    'リスト',
    'ローカル商品検索',
    '例「オフィス 予算 50 在庫あり」。キーワードや「在庫>=2」で現在の商品を絞り込みます。',
    '条件を追加',
    '該当する仕様数',
    '在庫ありの最低価格',
    '条件を解除',
    'タグ',
    'カテゴリー階層',
  ],
  ko: [
    '카드',
    '목록',
    '로컬 상품 찾기',
    '예시 “오피스 예산 50 재고 있음”. 키워드나 “재고>=2”로 현재 목록을 좁힙니다.',
    '조건 추가',
    '일치 옵션 수',
    '재고 보유 최저가',
    '조건 삭제',
    '태그',
    '카테고리 경로',
  ],
};
const content = z.object({
  slug: z.string(),
  paused: z.boolean(),
  brand: z.string(),
  theme: z.enum(['indigo', 'jade', 'plum', 'copper']).default('indigo'),
  seoTitle: z.string().default(''),
  seoDescription: z.string().default(''),
  announcement: z.string(),
  offers: z.array(published),
});
export function useStorefront(slug: string) {
  const query = useQuery({
    queryKey: ['public', slug],
    enabled: /^[a-z0-9][a-z0-9-]{0,47}$/.test(slug),
    queryFn: ({ signal }) => api(content, '', `/shops/${slug}`, { signal }),
    retry: false,
  });
  const data = query.error ? undefined : query.data;
  const lang = document.documentElement.lang;
  useEffect(() => {
    if (!data || !lang) return;
    const title = document.title;
    const next = data.seoTitle || data.brand || title;
    document.title = next;
    const meta = document.createElement('meta');
    meta.name = 'description';
    meta.content = data.seoDescription || data.announcement.slice(0, 200);
    if (meta.content) document.head.append(meta);
    const [accent, bg, shade] = {
      indigo: ['#304ac5', '#f4f5f9', '#18295a'],
      jade: ['#076852', '#f1f7f4', '#0b3534'],
      plum: ['#77386c', '#faf5f9', '#352048'],
      copper: ['#944324', '#fcf7f2', '#41251e'],
    }[data.theme];
    const style = document.body.style;
    const cover = document.querySelector<HTMLElement>('.login .cover');
    style.setProperty('--blue', accent);
    style.backgroundColor = bg;
    if (cover) cover.style.backgroundImage = `linear-gradient(113deg,${shade},${accent})`;
    return () => {
      if (document.title === next) document.title = title;
      meta.remove();
      style.removeProperty('--blue');
      style.removeProperty('background-color');
      cover?.style.removeProperty('background-image');
    };
  }, [data, lang]);
  return query;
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
  const [cards, list, finder, example, add, count, lowest, remove, tagsLabel, categoryLabel] =
    discovery[lang] ?? discovery.en;
  const [compact, setCompact] = useState(false);
  const [conversation, setConversation] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const availableTags = [...new Set(items.flatMap((item) => item.tags ?? []))].sort();
  const categories = [...new Set(items.flatMap((i) => paths(i.category)))].sort();
  const selected = categories.includes(category) ? category : '';
  const matches = [find, ...conversation].map(findOffer);
  const filtered = items.filter(
    (i, index) =>
      (!selected || paths(i.category).includes(selected)) &&
      tags.every((tag) => i.tags?.includes(tag)) &&
      (!stock || i.available > 0) &&
      (!featured || i.featured) &&
      (!kind || kind === i.kind) &&
      matches.every((test) => test(source[index]))
  );
  const best = filtered.reduce<Visible | undefined>(
    (a, b) => (b.available > 0 && (!a || BigInt(b.price) < BigInt(a.price)) ? b : a),
    undefined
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
      item.family || item.featured || item.tags?.length ? (
        <div style={{ marginBlock: 10, overflowWrap: 'anywhere' }}>
          {item.tags?.length ? (
            <small style={{ display: 'block' }}>{item.tags.map((tag) => `#${tag}`).join(' ')}</small>
          ) : null}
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
      <details
        style={{ background: '#fff', color: '#1a253f', borderRadius: 10, paddingInline: 12, marginBlock: 10 }}
      >
        <summary>{finder}</summary>
        <small>{example}</small>
        {conversation.map((q, index) => (
          <button
            type="button"
            key={q}
            className="plain"
            style={{ marginBlock: 6, overflowWrap: 'anywhere', maxWidth: '100%' }}
            aria-label={`${remove} ${q}`}
            onClick={() => setConversation(conversation.filter((_, i) => i !== index))}
          >
            {q} ×
          </button>
        ))}
        {conversation.length > 0 && (
          <div role="status" style={{ overflowWrap: 'anywhere' }}>
            {count} · {filtered.length}
            {best && (
              <div>
                {lowest} · {best.title} {best.variant} · ¥{formatCny(BigInt(best.price))} · {t.stock}{' '}
                {best.available}
              </div>
            )}
          </div>
        )}
        <form
          className="inline"
          style={{ paddingBottom: 12, flexWrap: 'wrap' }}
          onSubmit={(e) => {
            e.preventDefault();
            const value = String(new FormData(e.currentTarget).get('prompt')).trim();
            if (value && !conversation.includes(value)) setConversation([...conversation, value]);
            e.currentTarget.reset();
          }}
        >
          <input
            required
            name="prompt"
            maxLength={128}
            aria-label={finder}
            disabled={conversation.length >= 6}
          />
          <button type="submit" disabled={conversation.length >= 6}>
            {add}
          </button>
        </form>
      </details>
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
        <fieldset
          aria-label={categoryLabel}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBlock: 12 }}
        >
          {['', ...categories].map((c) => (
            <button
              key={c}
              type="button"
              style={{ maxWidth: '100%', overflowWrap: 'anywhere' }}
              className={selected === c ? '' : 'plain'}
              aria-pressed={selected === c}
              onClick={() => setCategory(c)}
            >
              {c.replaceAll('/', ' › ') || t.offers}
            </button>
          ))}
        </fieldset>
      )}
      {availableTags.length > 0 && (
        <fieldset aria-label={tagsLabel} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {availableTags.map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={tags.includes(tag)}
              className={tags.includes(tag) ? '' : 'plain'}
              onClick={() => setTags(tags.includes(tag) ? tags.filter((v) => v !== tag) : [...tags, tag])}
            >
              #{tag}
            </button>
          ))}
        </fieldset>
      )}
      {(items.length > 1 || kind || stock || featured || sort) && (
        <div className="inline" style={{ marginBlock: 12, flexWrap: 'wrap' }}>
          <button type="button" className="plain" aria-pressed={compact} onClick={() => setCompact(!compact)}>
            {compact ? cards : list}
          </button>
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
      {(find ||
        kind ||
        selected ||
        featured ||
        stock ||
        sort ||
        tags.length > 0 ||
        conversation.length > 0) && (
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
            setTags([]);
            setConversation([]);
          }}
        >
          {clear}
        </button>
      )}
      {ordered.length ? (
        compact ? (
          <div style={{ display: 'grid', gap: 10 }}>
            {ordered.map((item) => (
              <div key={item.sku}>{children([item])}</div>
            ))}
          </div>
        ) : (
          children(ordered)
        )
      ) : (
        <p>{t.empty}</p>
      )}
    </FxProvider>
  );
}

let destination: { slug: string; sku?: string } | undefined;
export function targetStore(slug: string, sku?: string) {
  destination = { slug, sku };
}
export function useStoreIntent(slug: string, ready: boolean, offers?: readonly { sku: string }[]) {
  useEffect(() => {
    if (!ready || !destination) return;
    const intent = destination;
    destination = undefined;
    if (intent.slug !== slug) return;
    const id = intent.sku
      ? offers?.some((item) => item.sku === intent.sku)
        ? `offer-${intent.sku}`
        : 'offers-title'
      : 'orders-title';
    const node = document.getElementById(id) ?? document.getElementById('offers-title');
    node?.focus();
    node?.scrollIntoView({ block: 'center' });
  }, [ready, slug, offers]);
}

export function PublicShop({ slug, t, select }: { slug: string; t: Text; select: (item: Offer) => void }) {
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
        {(items) => (
          <div className="grid">
            {items.map((item) => (
              <article key={item.sku}>
                <div className="between">
                  <h3 style={{ fontSize: 'inherit', margin: 0 }}>{item.title}</h3>
                  <strong>
                    ¥{formatCny(BigInt(item.price))}
                    <FxPrice cents={item.price} />
                  </strong>
                </div>
                {item.options}
                <Term days={item.serviceDays} />
                {item.description && <div style={{ whiteSpace: 'pre-wrap' }}>{item.description}</div>}
                <small>{item.available ? `${t.stock} · ${item.available}` : t.SOLD_OUT}</small>
                {item.available > 0 && !data.paused && (
                  <button type="button" onClick={() => select(item)}>
                    {t.buy}
                  </button>
                )}
              </article>
            ))}
          </div>
        )}
      </FilterOffers>
    </section>
  );
}
