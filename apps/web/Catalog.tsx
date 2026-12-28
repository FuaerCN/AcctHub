import {
  ArrowUpRight,
  ChevronRight,
  HelpCircle,
  LayoutGrid,
  LayoutList,
  Megaphone,
  Moon,
  ReceiptText,
  Search,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Store,
  Sun,
  UserRound,
  Wallet,
  X,
} from 'lucide-react';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import type { Offer } from '../../packages/contracts/store';
import { formatCny } from '../../packages/money';
import { BrandBadge } from './BrandIcon';
import { CategorySidebar } from './CategorySidebar';
import { FxPrice } from './Fx';
import type { Text } from './fields';
import { paths } from './find';

export const TagNames = createContext((tag: string, _lang: string) => tag);
export const Language = createContext('zh-CN');
const Layout = createContext(true);

const words: Record<string, string[]> = {
  'zh-CN': [
    '商品分类',
    '今日推荐',
    '全部席位',
    '商品与服务规格',
    '价格',
    '库存',
    '操作',
    '查看与购买',
    '充足',
    '购物',
    '查单',
    '帮助中心',
    '运营管理',
    '登录 / 注册',
    '切换主题',
    '筛选',
    'Item 列表',
    '网格卡片',
    '在线客服',
    '热门分类',
    '购买前请核对商品规格与交付说明。',
    '检索商品关键词…',
    '公告',
    '余额与充值',
  ],
  'zh-TW': [
    '商品分類',
    '今日推薦',
    '全部席位',
    '商品與服務規格',
    '價格',
    '庫存',
    '操作',
    '查看與購買',
    '充足',
    '購物',
    '查單',
    '幫助中心',
    '營運管理',
    '登入 / 註冊',
    '切換主題',
    '篩選',
    'Item 列表',
    '網格卡片',
    '線上客服',
    '熱門分類',
    '購買前請核對商品規格與交付說明。',
    '搜尋商品關鍵字…',
    '公告',
    '餘額與儲值',
  ],
  en: [
    'Categories',
    'Featured',
    'All Seats',
    'Products & specifications',
    'Price',
    'Stock',
    'Action',
    'Configure',
    'In stock',
    'Catalog',
    'Orders',
    'Help',
    'Admin',
    'Sign in',
    'Toggle theme',
    'Filter',
    'Item List',
    'Grid Cards',
    'Support',
    'Categories',
    'Review specifications and delivery details before ordering.',
    'Search products…',
    'Notices',
    'Wallet',
  ],
  ja: [
    '商品カテゴリ',
    '本日のおすすめ',
    '全商品',
    '商品と仕様',
    '価格',
    '在庫',
    '操作',
    '詳細と購入',
    '在庫あり',
    '商品',
    '注文',
    'ヘルプ',
    '運営管理',
    'ログイン',
    'テーマ切替',
    '条件',
    'リスト',
    'カード',
    'サポート',
    'カテゴリ',
    '購入前に仕様と受け取り方法をご確認ください。',
    '商品を検索…',
    'お知らせ',
    '残高と入金',
  ],
  ko: [
    '상품 분류',
    '오늘의 추천',
    '전체 상품',
    '상품 및 사양',
    '가격',
    '재고',
    '작업',
    '상세 및 구매',
    '재고 있음',
    '쇼핑',
    '주문',
    '도움말',
    '관리',
    '로그인',
    '테마 변경',
    '필터',
    '목록',
    '카드',
    '고객 지원',
    '카테고리',
    '구매 전 상품 사양 및 수령 방법을 확인하세요.',
    '상품 검색…',
    '공지',
    '잔액 및 충전',
  ],
};
export const catalogWords = (lang: string) => words[lang] ?? words.en;
export const navIcons = {
  store: ShoppingBag,
  finance: Wallet,
  manage: ShieldCheck,
  agent: Store,
  support: HelpCircle,
  account: UserRound,
  orders: ReceiptText,
};
export function Theme({ lang }: { lang: string }) {
  const [dark, setDark] = useState(() => localStorage.getItem('accthub.theme') === 'dark');
  useEffect(() => {
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);
  return (
    <button
      type="button"
      className="theme"
      aria-label={catalogWords(lang)[14]}
      aria-pressed={dark}
      onClick={() => {
        localStorage.setItem('accthub.theme', dark ? 'light' : 'dark');
        setDark(!dark);
      }}
    >
      {dark ? <Sun /> : <Moon />}
    </button>
  );
}
export function icon(title: string) {
  if (/api/i.test(title)) return 'cpu';
  return (
    [
      'claude',
      'openai',
      'gemini',
      'cursor',
      'midjourney',
      'netflix',
      'spotify',
      'youtube',
      'gmail',
      'notion',
      'cpu',
    ].find((k) => title.toLowerCase().includes(k)) ??
    (/gpt/i.test(title)
      ? 'openai'
      : /api/i.test(title)
        ? 'cpu'
        : /google/i.test(title)
          ? 'gemini'
          : /studio/i.test(title)
            ? 'midjourney'
            : 'puzzle')
  );
}
export function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="ticker paper-card">
      <Megaphone size={16} />
      <span>{children}</span>
      <small>1 / 1</small>
    </div>
  );
}
export function CatalogFrame({
  lang,
  t,
  category,
  choose,
  categories,
  items,
  find,
  search,
  compact,
  view,
  filters,
  more,
  children,
  featured,
  toggle,
}: {
  lang: string;
  t: Text;
  category: string;
  choose: (s: string) => void;
  categories: string[];
  items: Offer[];
  find: string;
  search: (s: string) => void;
  compact: boolean;
  view: (s: boolean) => void;
  filters: ReactNode;
  more: ReactNode;
  children: ReactNode;
  featured: boolean;
  toggle: (s: boolean) => void;
}) {
  const w = catalogWords(lang);
  const has = items.some((i) => i.featured);
  const highlighted = featured;
  const viewMode = compact ? 'list' : 'grid';
  const switchView = (mode: string) => view(mode === 'list');
  const subtitle = items.some((i) => i.tags?.length)
    ? [...new Set(items.flatMap((i) => i.tags ?? []))].slice(0, 5).join(' · ')
    : t.marketIntro;
  const roots = categories.filter((c) => !c.includes('/'));
  const groups = roots.map((c, id) => ({
    id,
    name: c,
    categories: categories
      .filter((v) => v.startsWith(`${c}/`) || (v === c && items.some((i) => paths(i.category).at(-1) === v)))
      .map((name, index) => ({
        id: index,
        slug: name,
        icon: icon(name),
        name: name.split('/').at(-1) ?? name,
        product_count: items.filter((i) => paths(i.category).includes(name)).length,
      })),
  }));
  return (
    <div className="classic flex flex-col lg:flex-row items-start gap-6">
      <CategorySidebar
        groups={groups}
        counts={{ featured: has ? items.filter((i) => i.featured).length : items.length, all: items.length }}
        activeCategory={category || (highlighted ? 'featured' : 'all')}
        t={{ categoriesHeading: w[0], featured: w[1], allProducts: w[2] }}
        onSelectCategory={(v) => {
          toggle(v === 'featured' && has);
          choose(['featured', 'all'].includes(v) ? '' : v);
        }}
      />
      <section className="flex-1 min-w-0 w-full">
        <div className="paper-card rounded-2xl overflow-hidden">
          {' '}
          <div className="p-5 sm:p-6 border-b" style={{ borderColor: 'var(--border-color)' }}>
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div>
                <div
                  className="text-[10.5px] font-mono-num uppercase tracking-[0.15em]"
                  style={{ color: 'var(--accent)' }}
                >
                  {'CURATED CATALOG'}
                </div>
                <h1
                  id="offers-title"
                  tabIndex={-1}
                  className="font-editorial text-2xl sm:text-[28px] font-semibold mt-1 leading-tight"
                >
                  {category || (highlighted ? w[1] : w[2])}
                </h1>
                {subtitle && (
                  <p className="text-xs sm:text-[13px] mt-1.5" style={{ color: 'var(--ink-secondary)' }}>
                    {subtitle}
                  </p>
                )}
              </div>

              {/* 搜索框与视图模式切换 */}
              <div className="flex flex-wrap items-center gap-2.5">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    search(find.trim());
                  }}
                  className="flex items-center rounded-full border p-1 pl-3.5 transition-colors"
                  style={{
                    borderColor: 'var(--border-color)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <Search className="w-3.5 h-3.5 mr-2 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                  <input
                    id="catalog-search"
                    maxLength={128}
                    type="search"
                    value={find}
                    onChange={(e) => search(e.target.value)}
                    aria-label={w[21]}
                    placeholder={w[21]}
                    className="bg-transparent border-0 outline-none text-xs w-36 sm:w-48"
                    style={{ color: 'var(--ink-primary)' }}
                  />
                  {find && (
                    <button
                      type="button"
                      onClick={() => {
                        search('');
                      }}
                      className="p-1 cursor-pointer"
                      style={{ color: 'var(--ink-muted)' }}
                      aria-label={t.search}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="submit"
                    className="px-3.5 py-1.5 rounded-full text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--ink-primary)', color: 'var(--bg-canvas)' }}
                  >
                    {t.search}
                  </button>
                </form>

                {/* 列表 / 网格卡片视图切换 */}
                <fieldset
                  className="inline-flex items-center p-1 rounded-full border m-0"
                  style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
                  aria-label={w[15]}
                >
                  <button
                    type="button"
                    aria-pressed={viewMode === 'list'}
                    aria-label={w[16]}
                    onClick={() => switchView('list')}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors"
                    style={{
                      backgroundColor: viewMode === 'list' ? 'var(--bg-surface)' : 'transparent',
                      color: viewMode === 'list' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                      boxShadow: viewMode === 'list' ? '0 1px 3px rgb(0 0 0 / 0.08)' : 'none',
                    }}
                  >
                    <LayoutList className="w-3.5 h-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">{w[16]}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewMode === 'grid'}
                    aria-label={w[17]}
                    onClick={() => switchView('grid')}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors"
                    style={{
                      backgroundColor: viewMode === 'grid' ? 'var(--bg-surface)' : 'transparent',
                      color: viewMode === 'grid' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                      boxShadow: viewMode === 'grid' ? '0 1px 3px rgb(0 0 0 / 0.08)' : 'none',
                    }}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{w[17]}</span>
                  </button>
                </fieldset>
              </div>
            </div>
            <div
              className="filters mt-4 pt-4 border-t flex flex-wrap items-center gap-2"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <SlidersHorizontal size={14} />
              {w[15]}
              {filters}
              {more}
            </div>
          </div>
          <Layout.Provider value={compact}>
            {compact ? (
              <div>
                {' '}
                <div
                  className="hidden sm:flex items-center justify-between px-5 py-2.5 text-[11px] font-medium uppercase tracking-wider border-b"
                  style={{
                    borderColor: 'var(--border-color)',
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--ink-muted)',
                  }}
                >
                  <span>{w[3]}</span>
                  <div className="flex items-center gap-7 pr-4">
                    <span className="min-w-[78px] text-right">{w[4]}</span>
                    <span className="min-w-[64px] text-center">{t.stock}</span>
                    <span className="min-w-[96px] text-right">{w[6]}</span>
                  </div>
                </div>
                {children}
              </div>
            ) : (
              <div className="p-5 sm:p-6 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {children}
              </div>
            )}
          </Layout.Provider>
        </div>
      </section>
    </div>
  );
}
function getTagStyle(tag: string) {
  return /自动|全程|4K|API|Auto|保証/.test(tag)
    ? { bg: 'var(--success-soft)', color: 'var(--success)' }
    : { bg: 'var(--bg-subtle)', color: 'var(--ink-secondary)' };
}
export function ProductRow({
  item,
  t,
  buy,
  blocked,
  extra,
}: {
  item: Offer & { options?: ReactNode };
  t: Text;
  buy: () => void;
  blocked?: boolean;
  extra?: ReactNode;
}) {
  const w = catalogWords(useContext(Language));
  const viewMode = useContext(Layout) ? 'list' : 'grid',
    title = item.title,
    subtitle = item.description,
    tags = item.tags?.length ? item.tags : [item.category || t[item.kind]];
  const isOut = item.available <= 0,
    ctaLabel = isOut ? t.SOLD_OUT : w[7];
  const stockLabel = isOut ? t.SOLD_OUT : item.available > 3 ? w[8] : [t.stock, item.available].join(' ');
  const stockColor = isOut ? 'var(--danger)' : item.available <= 3 ? 'var(--accent)' : 'var(--success)';
  const stockBg = isOut ? 'var(--danger-soft)' : 'var(--success-soft)';
  const price = (
    <>
      ¥{formatCny(BigInt(item.price))}
      <FxPrice cents={item.price} />
    </>
  );
  const original =
    item.retail && BigInt(item.retail) > BigInt(item.price)
      ? '¥'.concat(formatCny(BigInt(item.retail)))
      : null;
  if (viewMode === 'grid') {
    return (
      <article
        id={`offer-${item.sku}`}
        tabIndex={-1}
        className="acct-catalog-card group paper-card paper-card-hover rounded-2xl p-5 flex flex-col justify-between gap-4 no-underline"
      >
        <div>
          <div className="flex items-start justify-between gap-3">
            <BrandBadge icon={icon(title)} size="md" />
            <div className="flex items-center gap-1.5">
              <span
                className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                style={{
                  backgroundColor: stockBg,
                  color: stockColor,
                }}
              >
                {stockLabel}
              </span>
            </div>
          </div>

          <h3
            className="font-editorial text-[17px] font-semibold mt-3.5 leading-snug group-hover:underline decoration-1 underline-offset-4"
            style={{ color: 'var(--ink-primary)' }}
          >
            {title}
          </h3>
          {item.options}
          {extra && (
            <details className="row-more">
              <summary aria-label={title}>
                <ChevronRight size={14} />
              </summary>
              <div>
                {subtitle}
                {extra}
              </div>
            </details>
          )}
          {subtitle && (
            <p
              className="text-xs mt-1.5 line-clamp-2 leading-relaxed"
              style={{ color: 'var(--ink-secondary)' }}
            >
              {subtitle}
            </p>
          )}

          <div className="flex flex-wrap gap-1.5 mt-3">
            {tags.slice(0, 4).map((tag) => {
              const st = getTagStyle(tag);
              return (
                <span
                  key={tag}
                  className="text-[11px] px-2 py-0.5 rounded-md font-medium"
                  style={{ backgroundColor: st.bg, color: st.color }}
                >
                  {tag}
                </span>
              );
            })}
          </div>
        </div>

        <div
          className="pt-3.5 border-t flex items-end justify-between gap-2"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono-num text-xl font-semibold" style={{ color: 'var(--ink-primary)' }}>
                {price}
              </span>
              {original && (
                <span className="font-mono-num text-xs line-through" style={{ color: 'var(--ink-muted)' }}>
                  {original}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={blocked || isOut}
            aria-label={isOut ? t.SOLD_OUT : t.buy}
            onClick={buy}
            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors"
            style={{
              backgroundColor: isOut ? 'var(--bg-subtle)' : 'var(--ink-primary)',
              color: isOut ? 'var(--ink-muted)' : 'var(--bg-canvas)',
            }}
          >
            {ctaLabel}
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </article>
    );
  }

  // 列表行视图
  return (
    <article
      id={`offer-${item.sku}`}
      tabIndex={-1}
      className="acct-catalog-row group flex flex-col sm:flex-row sm:items-center justify-between gap-4 px-5 py-4 border-b last:border-b-0 transition-colors no-underline hover:bg-[var(--bg-canvas)]"
      style={{ borderColor: 'var(--border-color)' }}
    >
      {/* 左侧：图标 + 标题 + 副标题 + 标签 */}
      <div className="flex items-start sm:items-center gap-3.5 min-w-0 flex-1">
        <div className="mt-0.5 sm:mt-0">
          <BrandBadge icon={icon(title)} size="md" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h3
              className="text-[15px] font-semibold leading-snug group-hover:underline decoration-1 underline-offset-4 truncate max-w-full"
              style={{ color: 'var(--ink-primary)' }}
            >
              {title}
            </h3>
            {item.options}
            {extra && (
              <details className="row-more">
                <summary aria-label={title}>
                  <ChevronRight size={14} />
                </summary>
                <div>
                  {subtitle}
                  {extra}
                </div>
              </details>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
            {tags.map((tag) => {
              const st = getTagStyle(tag);
              return (
                <span
                  key={tag}
                  className="text-[11px] px-2 py-0.5 rounded-md font-medium"
                  style={{ backgroundColor: st.bg, color: st.color }}
                >
                  {tag}
                </span>
              );
            })}
          </div>
        </div>
      </div>

      {/* 右侧：价格 + 库存 + 操作按钮 */}
      <div className="flex items-center justify-between sm:justify-end gap-5 sm:gap-7 shrink-0 pl-[54px] sm:pl-0">
        <div className="text-left sm:text-right min-w-[78px]">
          <div className="font-mono-num text-[16px] font-semibold" style={{ color: 'var(--ink-primary)' }}>
            {price}
          </div>
          {original && <del>{original}</del>}
        </div>

        <div className="text-center min-w-[64px]">
          <span
            className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded-full"
            style={{
              backgroundColor: isOut ? stockBg : 'var(--bg-subtle)',
              color: stockColor,
            }}
          >
            <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: stockColor }} />
            {stockLabel}
          </span>
        </div>

        <button
          type="button"
          disabled={blocked || isOut}
          aria-label={isOut ? t.SOLD_OUT : t.buy}
          onClick={buy}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-medium transition-all group-hover:translate-x-0.5"
          style={{
            backgroundColor: isOut ? 'var(--bg-subtle)' : 'var(--accent)',
            color: isOut ? 'var(--ink-muted)' : '#FAF9F5',
          }}
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          {ctaLabel}
        </button>
      </div>
    </article>
  );
}
