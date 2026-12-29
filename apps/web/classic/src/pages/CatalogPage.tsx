import { LayoutGrid, LayoutList, Loader2, Search, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveLocalizedField } from '../../shared/domain/i18n';

const AnnouncementTicker = lazy(() =>
  import('../components/AnnouncementTicker').then((m) => ({ default: m.AnnouncementTicker }))
);

import { CartLink } from '../components/CartLink';
import { CategorySidebar } from '../components/CategorySidebar';
import { ProductCard } from '../components/ProductCard';
import { getStorefrontAgentRate } from '../features/storefront/agent-pricing';
import { fmt, useI18n } from '../i18n';
import { useStorefrontI18n } from '../i18n/namespaces/storefront';
import { CATALOG_TAG_FILTERS } from '../i18n/namespaces/storefront/tag-filters';
import { prefetchSmartSearchChunk, scheduleStorefrontIdlePrefetch } from '../lib/routePrefetch';
import { useProductsQuery } from '../queries/storefront.queries';
import type { Announcement, BootstrapPayload, UserProfile } from '../types';

export const CATALOG_RENDER_BATCH = 48;

interface CatalogPageProps {
  bootstrap: BootstrapPayload | null;
  user: UserProfile | null;
  onOpenSearch: () => void;
  onOpenAnnouncements: () => void;
  onSelectAnnouncement: (item: Announcement) => void;
  onOpenWelcomePopup: () => void;
}

export function CatalogPage({
  bootstrap,
  user,
  onOpenSearch,
  onOpenAnnouncements,
  onSelectAnnouncement,
  onOpenWelcomePopup,
}: CatalogPageProps) {
  const { locale, messages: t } = useI18n();
  const sf = useStorefrontI18n();
  const [selectedCategory, setActiveCategory] = useState<string>();
  // 没有推荐商品的店铺默认展示全部，保留顾客后续主动选择的筛选项。
  const activeCategory = selectedCategory ?? (bootstrap?.counts.featured === 0 ? 'all' : 'featured');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem('accthub_view_mode');
        if (saved === 'list' || saved === 'grid') return saved;
      }
    } catch (err) {
      console.warn('Failed to read view mode:', err);
    }
    return (bootstrap?.settings?.default_view_mode as 'list' | 'grid') || 'list';
  });
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [activeTag, setActiveTag] = useState('');

  useEffect(() => {
    if (!bootstrap?.settings?.default_view_mode) return;
    let savedMode: string | null = null;
    try {
      savedMode = localStorage.getItem('accthub_view_mode');
    } catch {
      savedMode = null;
    }
    if (!savedMode) {
      setViewMode(bootstrap.settings.default_view_mode === 'grid' ? 'grid' : 'list');
    }
  }, [bootstrap?.settings?.default_view_mode]);

  const productsQuery = useProductsQuery({
    category: appliedQuery ? 'all' : activeCategory,
    q: appliedQuery || undefined,
    tag: activeTag || undefined,
  });
  const products = productsQuery.data?.items ?? [];
  const loading = productsQuery.isLoading;
  const [visibleCount, setVisibleCount] = useState<number>(CATALOG_RENDER_BATCH);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  // 切换分类、标签或提交搜索时重置首帧渐进挂载窗口，保障数百商品目录首帧挂载 < 4ms
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在筛选维度变化时重置渲染窗口
  useEffect(() => {
    setVisibleCount(CATALOG_RENDER_BATCH);
  }, [activeCategory, appliedQuery, activeTag]);

  // 目录首屏数据就绪后，利用浏览器空闲帧仅预热商品详情，查单按需加载
  useEffect(() => {
    if (loading) return;
    return scheduleStorefrontIdlePrefetch();
  }, [loading]);

  const hasMoreProducts = products.length > visibleCount;
  const visibleProducts = useMemo(
    () => (hasMoreProducts ? products.slice(0, visibleCount) : products),
    [hasMoreProducts, products, visibleCount]
  );

  useEffect(() => {
    if (!hasMoreProducts || typeof IntersectionObserver === 'undefined') return;
    const node = loadMoreRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(products.length, prev + CATALOG_RENDER_BATCH));
        }
      },
      { rootMargin: '480px 0px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMoreProducts, products.length]);

  const handleSelectCategory = useCallback((slug: string) => {
    setAppliedQuery('');
    setSearchInput('');
    setActiveCategory(slug);
  }, []);

  const activeCategoryMeta = useMemo(() => {
    if (appliedQuery) {
      return {
        eyebrow: 'SEARCH RESULTS',
        title: fmt(sf.catSearchTitle, { query: appliedQuery }),
        subtitle: fmt(sf.catSearchSub, { count: products.length }),
      };
    }
    if (activeCategory === 'featured') {
      return {
        eyebrow: 'CURATED CATALOG',
        title: resolveLocalizedField({
          locale,
          baseZh: t.featured,
          legacyEn: bootstrap?.settings?.hero_title_en || t.featured,
          field: 'title',
        }),
        subtitle: resolveLocalizedField({
          locale,
          baseZh: bootstrap?.settings?.hero_subtitle || '',
          legacyEn: bootstrap?.settings?.hero_subtitle_en,
          field: 'subtitle',
        }),
      };
    }
    if (activeCategory === 'all') {
      return {
        eyebrow: 'ALL SEATS & COMPUTE',
        title: t.allProducts,
        subtitle: sf.catAllSub,
      };
    }
    for (const g of bootstrap?.groups || []) {
      const found = g.categories.find((c) => c.slug === activeCategory);
      if (found) {
        return {
          eyebrow: resolveLocalizedField({
            locale,
            baseZh: g.name,
            legacyEn: g.name_en,
            translationsJson: g.translations_json,
            field: 'title',
          }).toUpperCase(),
          title: resolveLocalizedField({
            locale,
            baseZh: found.name,
            legacyEn: found.name_en,
            translationsJson: found.translations_json,
            field: 'title',
          }),
          subtitle: found.badge_text
            ? fmt(sf.catChannelFeature, { badge: found.badge_text })
            : sf.catDefaultSub,
        };
      }
    }
    return { eyebrow: 'CATALOG', title: t.catalogHeading, subtitle: '' };
  }, [activeCategory, appliedQuery, bootstrap, locale, products.length, sf, t]);

  const switchView = (mode: 'list' | 'grid') => {
    setViewMode(mode);
    try {
      localStorage.setItem('accthub_view_mode', mode);
    } catch (err) {
      console.warn('Failed to persist view mode:', err);
    }
  };

  const agentRate = getStorefrontAgentRate(user, bootstrap?.tenant);
  const banner = bootstrap?.settings?.announcement_banner;
  const tickerEnabled = (bootstrap?.settings?.ticker_enabled ?? 'true') !== 'false';
  const tickerIncludeNotices = (bootstrap?.settings?.ticker_include_notices ?? 'true') !== 'false';
  const tickerAnnouncements = tickerIncludeNotices ? bootstrap?.announcements || [] : [];
  const hasTickerContent = Boolean(banner?.trim() || tickerAnnouncements.length > 0);
  const showSmartBar = bootstrap?.settings?.show_smart_bar !== 'false';

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-6 sm:py-8">
      {/* 多公告滚动条 */}
      {tickerEnabled && hasTickerContent && (
        <Suspense fallback={null}>
          <AnnouncementTicker
            announcements={tickerAnnouncements}
            extraBannerText={banner}
            mode={bootstrap?.settings?.ticker_mode || 'vertical'}
            onOpenAll={onOpenAnnouncements}
            onSelectAnnouncement={onSelectAnnouncement}
            onOpenWelcomePopup={onOpenWelcomePopup}
          />
        </Suspense>
      )}

      {/* 主双栏布局：分组分类侧栏与主商品区 */}
      <div className="flex flex-col lg:flex-row items-start gap-6">
        <CategorySidebar
          groups={bootstrap?.groups || []}
          counts={bootstrap?.counts || { featured: 0, all: 0 }}
          activeCategory={appliedQuery ? '' : activeCategory}
          onSelectCategory={handleSelectCategory}
        />

        <main className="flex-1 min-w-0 w-full">
          <div className="paper-card rounded-2xl overflow-hidden">
            {/* 目录顶部标题栏 */}
            <div className="p-5 sm:p-6 border-b" style={{ borderColor: 'var(--border-color)' }}>
              <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
                <div>
                  <div
                    className="text-[10.5px] font-mono-num uppercase tracking-[0.15em]"
                    style={{ color: 'var(--accent)' }}
                  >
                    {activeCategoryMeta.eyebrow}
                  </div>
                  <h1 className="font-editorial text-2xl sm:text-[28px] font-semibold mt-1 leading-tight">
                    {activeCategoryMeta.title}
                  </h1>
                  {activeCategoryMeta.subtitle && (
                    <p className="text-xs sm:text-[13px] mt-1.5" style={{ color: 'var(--ink-secondary)' }}>
                      {activeCategoryMeta.subtitle}
                    </p>
                  )}
                </div>

                {/* 搜索框与视图模式切换 */}
                <div className="flex flex-wrap items-center gap-2.5">
                  <CartLink user={user} bootstrap={bootstrap} />
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setAppliedQuery(searchInput.trim());
                    }}
                    className="flex min-w-0 max-w-full items-center rounded-full border p-1 pl-3.5 transition-colors"
                    style={{
                      borderColor: 'var(--border-color)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <Search className="w-3.5 h-3.5 mr-2 shrink-0" style={{ color: 'var(--ink-muted)' }} />
                    <input
                      type="search"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      aria-label={sf.catSearchPlaceholder}
                      placeholder={sf.catSearchPlaceholder}
                      className="bg-transparent border-0 outline-none text-xs min-w-0 w-36 sm:w-48"
                      style={{ color: 'var(--ink-primary)' }}
                    />
                    {appliedQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchInput('');
                          setAppliedQuery('');
                        }}
                        className="p-1 cursor-pointer"
                        style={{ color: 'var(--ink-muted)' }}
                        aria-label={sf.catClearSearchAria}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="submit"
                      className="shrink-0 px-3.5 py-1.5 rounded-full text-xs font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--ink-primary)', color: 'var(--bg-canvas)' }}
                    >
                      {t.searchBtn}
                    </button>
                  </form>

                  {/* 列表 / 网格卡片视图切换 */}
                  <fieldset
                    className="inline-flex items-center p-1 rounded-full border m-0"
                    style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
                    aria-label={sf.catViewSwitchAria}
                  >
                    <button
                      type="button"
                      aria-pressed={viewMode === 'list'}
                      aria-label={t.viewList}
                      onClick={() => switchView('list')}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors"
                      style={{
                        backgroundColor: viewMode === 'list' ? 'var(--bg-surface)' : 'transparent',
                        color: viewMode === 'list' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                        boxShadow: viewMode === 'list' ? '0 1px 3px rgb(0 0 0 / 0.08)' : 'none',
                      }}
                    >
                      <LayoutList className="w-3.5 h-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">{t.viewList}</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={viewMode === 'grid'}
                      aria-label={t.viewGrid}
                      onClick={() => switchView('grid')}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors"
                      style={{
                        backgroundColor: viewMode === 'grid' ? 'var(--bg-surface)' : 'transparent',
                        color: viewMode === 'grid' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                        boxShadow: viewMode === 'grid' ? '0 1px 3px rgb(0 0 0 / 0.08)' : 'none',
                      }}
                    >
                      <LayoutGrid className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">{t.viewGrid}</span>
                    </button>
                  </fieldset>
                </div>
              </div>

              {/* 筛选标签与智能导购入口 */}
              <div
                className="mt-4 pt-4 border-t flex flex-wrap items-center justify-between gap-3"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className="inline-flex items-center gap-1 text-[11px] mr-1"
                    style={{ color: 'var(--ink-muted)' }}
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    {sf.catFilterLabel}
                  </span>
                  {CATALOG_TAG_FILTERS.map((tagItem) => {
                    const active = activeTag === tagItem.value;
                    return (
                      <button
                        key={tagItem.key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setActiveTag(tagItem.value)}
                        className="px-2.5 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                          color: active ? 'var(--accent)' : 'var(--ink-secondary)',
                          border: `1px solid ${active ? 'transparent' : 'var(--border-color)'}`,
                        }}
                      >
                        {sf[tagItem.key]}
                      </button>
                    );
                  })}
                </div>

                {showSmartBar && (
                  <button
                    type="button"
                    onPointerEnter={prefetchSmartSearchChunk}
                    onFocus={prefetchSmartSearchChunk}
                    onClick={onOpenSearch}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium cursor-pointer border transition-colors"
                    style={{
                      borderColor: 'var(--border-strong)',
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--ink-primary)',
                    }}
                  >
                    <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                    {sf.catTrySmartMatch}
                  </button>
                )}
              </div>
            </div>

            {/* 商品列表 / 网格主体 */}
            {loading ? (
              <div
                className="py-20 flex flex-col items-center justify-center gap-3"
                style={{ color: 'var(--ink-muted)' }}
              >
                <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--accent)' }} />
                <span className="text-xs">{sf.catSyncingStock}</span>
              </div>
            ) : products.length === 0 ? (
              <div className="py-20 px-6 text-center">
                <p className="font-editorial text-xl font-medium">{sf.catEmptyTitle}</p>
                <p className="text-xs mt-1.5" style={{ color: 'var(--ink-muted)' }}>
                  {sf.catEmptyDesc}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTag('');
                    setAppliedQuery('');
                    setSearchInput('');
                    setActiveCategory('all');
                  }}
                  className="mt-4 px-4 py-2 rounded-full text-xs font-medium cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
                >
                  {sf.catViewAllBtn}
                </button>
              </div>
            ) : viewMode === 'list' ? (
              <div>
                <div
                  className="hidden sm:flex items-center justify-between px-5 py-2.5 text-[11px] font-medium uppercase tracking-wider border-b"
                  style={{
                    borderColor: 'var(--border-color)',
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--ink-muted)',
                  }}
                >
                  <span>{sf.catListColSpec}</span>
                  <div className="acct-catalog-columns shrink-0">
                    <span className="text-right">{t.price}</span>
                    <span className="text-center">{t.stock}</span>
                    <span className="text-center">{sf.catListColAction}</span>
                  </div>
                </div>
                <div>
                  {visibleProducts.map((product) => (
                    <ProductCard
                      key={product.id}
                      product={product}
                      viewMode="list"
                      showWholesale={agentRate !== null}
                      agentRate={agentRate}
                      agentTier={user?.agent_tier}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div
                className="p-5 sm:p-6 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
                style={{ backgroundColor: 'var(--bg-canvas)' }}
              >
                {visibleProducts.map((product) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    viewMode="grid"
                    showWholesale={agentRate !== null}
                    agentRate={agentRate}
                    agentTier={user?.agent_tier}
                  />
                ))}
              </div>
            )}
            {!loading && hasMoreProducts && (
              <div
                ref={loadMoreRef}
                className="py-4 px-5 border-t flex justify-center"
                style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-surface)' }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setVisibleCount((prev) => Math.min(products.length, prev + CATALOG_RENDER_BATCH))
                  }
                  className="px-4 py-1.5 rounded-full border text-xs font-medium cursor-pointer transition-colors"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--ink-secondary)' }}
                >
                  {fmt(t.loadMoreProducts, { remaining: products.length - visibleCount })}
                </button>
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
