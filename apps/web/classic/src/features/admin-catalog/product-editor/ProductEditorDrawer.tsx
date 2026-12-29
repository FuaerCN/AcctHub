/**
 * 商品全功能滑出式编辑器主壳
 */

import { CheckCircle2, Loader2, Save, X } from 'lucide-react';
import type React from 'react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { discountDisplay } from '../../../../shared/domain/money';
import { openConfirm } from '../../../components/ConfirmDialog';
import { fmt } from '../../../i18n';
import { useAdminProductEditorI18n } from '../../../i18n/namespaces/admin-product-editor';
import { useCommonModalsI18n } from '../../../i18n/namespaces/common-modals';
import { toast } from '../../../lib/toast';
import {
  attachDialogLightDismissFallback,
  closeDialogSmoothly,
  openDialogModal,
} from '../../../lib/uiHelpers';
import { useProductQuery } from '../../../queries/storefront.queries';
import { ProductBasicSection } from './ProductBasicSection';
import { ProductEditorHeader } from './ProductEditorHeader';
import { computeProductMarginCheck, type EditableProduct } from './product-editor.types';

export type { EditableProduct } from './product-editor.types';

const loadSpecsSection = () =>
  import('./ProductSpecsSection').then((m) => ({ default: m.ProductSpecsSection }));
const loadMarketingSection = () =>
  import('./ProductMarketingSection').then((m) => ({ default: m.ProductMarketingSection }));
const loadContentSection = () => import('./ProductContentFormsSection');
const loadFormsFaqSection = () => import('./ProductFormsFaqSection');
const loadAiAssistantPanel = () =>
  import('./ProductAiAssistantPanel').then((m) => ({ default: m.ProductAiAssistantPanel }));
const loadPreviewView = () =>
  import('../../product/ProductPreviewView').then((m) => ({ default: m.ProductPreviewView }));

const LazyProductSpecsSection = lazy(loadSpecsSection);
const LazyProductMarketingSection = lazy(loadMarketingSection);
const LazyProductContentSection = lazy(loadContentSection);
const LazyProductFormsFaqSection = lazy(loadFormsFaqSection);
const LazyProductAiAssistantPanel = lazy(loadAiAssistantPanel);
const LazyProductPreviewView = lazy(loadPreviewView);

interface ProductEditorDrawerProps {
  open: boolean;
  product: EditableProduct | null;
  categories: Array<{ id: number; name: string }>;
  agentTiers?: Array<{ name: string; discount_rate: number }>;
  isSuperAdmin?: boolean;
  onClose: () => void;
  onSave: (draft: EditableProduct) => Promise<void>;
}

type EditorSection = 'basic' | 'specs' | 'marketing' | 'content' | 'forms';

function prefetchEditorSection(section: EditorSection): void {
  if (section === 'specs') void loadSpecsSection();
  else if (section === 'marketing') void loadMarketingSection();
  else if (section === 'content') void loadContentSection();
  else if (section === 'forms') void loadFormsFaqSection();
}

export function ProductEditorDrawer({
  open,
  product,
  categories,
  agentTiers = [],
  isSuperAdmin = false,
  onClose,
  onSave,
}: ProductEditorDrawerProps) {
  const ape = useAdminProductEditorI18n();
  const m = useCommonModalsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [drawerMode, setDrawerMode] = useState<'edit' | 'preview'>('edit');
  const [section, setSection] = useState<EditorSection>('basic');
  const [draft, setDraft] = useState<EditableProduct | null>(() => (product ? { ...product } : null));
  const [tagsText, setTagsText] = useState(() => (product?.tags || []).join(', '));
  const [saving, setSaving] = useState(false);
  const [previewSpecId, setPreviewSpecId] = useState(() => product?.specs?.[0]?.id || 'default');
  const [aiOpen, setAiOpen] = useState(false);
  const [aiAppliedBanner, setAiAppliedBanner] = useState('');

  const activeProductId = open && isSuperAdmin ? (product?.id ?? undefined) : undefined;

  // 按需门控网络查询：仅切换到「整页预览」时才查询前台实时库存与销量，默认编辑态零额外请求
  const productQuery = useProductQuery(
    open && drawerMode === 'preview' && product?.id ? String(product.id) : undefined
  );
  const liveProductMeta = productQuery.data?.product ?? null;

  useEffect(() => {
    if (!product) return;
    setDraft({ ...product });
    setTagsText((product.tags || []).join(', '));
    setDrawerMode('edit');
    setSection('basic');
    toast.clearErrors();
    setAiOpen(false);
    setAiAppliedBanner('');
    setPreviewSpecId(product.specs?.[0]?.id || 'default');
  }, [product]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) openDialogModal(dialog);
    else if (!open && dialog.open) void closeDialogSmoothly(dialog);
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return attachDialogLightDismissFallback(dialog, onClose);
  }, [onClose]);

  const handleClose = useCallback(() => {
    void closeDialogSmoothly(dialogRef.current).then(onClose);
  }, [onClose]);

  const handleToggleAi = useCallback(() => {
    void loadAiAssistantPanel();
    setDrawerMode((prevMode) => {
      if (prevMode === 'preview') {
        setAiOpen(true);
        return 'edit';
      }
      setAiOpen((prevAi) => !prevAi);
      return prevMode;
    });
  }, []);

  const handleCloseAi = useCallback(() => setAiOpen(false), []);
  const handleBackToEdit = useCallback(() => setDrawerMode('edit'), []);
  const handlePrefetchAi = useCallback(() => {
    void loadAiAssistantPanel();
  }, []);
  const handlePrefetchPreview = useCallback(() => {
    void loadPreviewView();
  }, []);

  const handleAiApply = useCallback(
    (nextDraft: EditableProduct, nextTags: string, count: number) => {
      setDraft(nextDraft);
      setTagsText(nextTags);
      setAiOpen(false);
      if (count > 0) {
        setAiAppliedBanner(fmt(ape.peAiAppliedBanner, { count }));
      }
    },
    [ape.peAiAppliedBanner]
  );

  const lowestTier = useMemo(() => {
    if (!agentTiers || agentTiers.length === 0)
      return { name: ape.peLowestTierFallback, discount_rate: 0.72 };
    return [...agentTiers].sort((a, b) => a.discount_rate - b.discount_rate)[0];
  }, [agentTiers, ape.peLowestTierFallback]);

  // 窄依赖毛利防亏计算：仅在价格、成本与规格数组变更时重算，输入标题/详情/FAQ/标签零重算开销
  const draftBasePrice = draft?.base_price;
  const draftCostPrice = draft?.cost_price;
  const draftSpecs = draft?.specs;
  const marginCheck = useMemo(() => {
    if (draftBasePrice === undefined || !draftSpecs) {
      return { baseAgentPrice: 0, baseLoss: 0, baseSafeRetail: 0, issues: [] };
    }
    return computeProductMarginCheck(
      {
        base_price: draftBasePrice,
        cost_price: draftCostPrice ?? null,
        specs: draftSpecs,
      } as EditableProduct,
      lowestTier,
      ape
    );
  }, [draftBasePrice, draftCostPrice, draftSpecs, lowestTier, ape]);

  const previewComputed = useMemo(() => {
    if (!draft || drawerMode !== 'preview') return null;
    const previewTags = tagsText
      .split(/[,，\n]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const previewCategoryName = categories.find((c) => c.id === draft.category_id)?.name || '';
    const previewSpecsList =
      draft.specs.length > 0
        ? draft.specs
        : [
            {
              id: 'default',
              name: ape.peStdSpecName,
              price: Number(draft.base_price || 0),
              original_price: draft.original_price ?? undefined,
            },
          ];
    const activePreviewSpec = previewSpecsList.find((s) => s.id === previewSpecId) || previewSpecsList[0];
    const previewTotalStock =
      draft.stock_mode === 'seats'
        ? Math.max(0, Number(draft.seat_total || 0) - Number(draft.seat_used || 0))
        : draft.stock_mode === 'manual_stock' || draft.delivery_type === 'api_key'
          ? Math.max(0, Number(draft.manual_stock || 0))
          : (liveProductMeta?.available_stock ?? 0);
    const viewSpecs = previewSpecsList.map((s) => ({
      id: s.id,
      name: s.name,
      price: Number(s.price || 0),
      originalPrice: s.original_price,
      stock:
        draft.stock_mode === 'cards'
          ? (liveProductMeta?.spec_stock?.[s.id] ?? previewTotalStock)
          : previewTotalStock,
      badge: s.badge,
      description: s.description,
    }));
    return {
      previewTags,
      previewCategoryName,
      activeSpecId: activePreviewSpec?.id || '',
      previewTotalStock,
      viewSpecs,
    };
  }, [ape.peStdSpecName, categories, draft, drawerMode, liveProductMeta, previewSpecId, tagsText]);

  if (!draft)
    return <dialog ref={dialogRef} aria-label={ape.peHeaderNewTitle} className="acct-dialog acct-drawer" />;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    toast.clearErrors();

    let allowBelowCost = false;
    if (marginCheck.issues.length > 0) {
      const top = marginCheck.issues[0];
      const ok = await openConfirm({
        title: ape.peWarnTitle,
        description: fmt(ape.peWarnDesc, {
          count: marginCheck.issues.length,
          tierName: lowestTier.name,
          ...discountDisplay(lowestTier.discount_rate),
        }),
        detail: fmt(ape.peWarnDetail, {
          label: top.label,
          sell: top.sell,
          agentPrice: top.agentPrice,
          cost: top.cost,
          loss: top.loss,
          safeSell: top.safeSell,
        }),
        confirmLabel: ape.peWarnConfirm,
        cancelLabel: ape.peWarnCancel,
        tone: 'danger',
      });
      if (!ok) return;
      allowBelowCost = true;
    }

    setSaving(true);
    try {
      const parsedTags = tagsText
        .split(/[,，]/)
        .map((x) => x.trim())
        .filter(Boolean);
      await onSave({ ...draft, tags: parsedTags, allow_below_cost: allowBelowCost });
      handleClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : ape.peSaveFailErr, { alertRole: false });
    } finally {
      setSaving(false);
    }
  };

  const sectionTabs: Array<{ id: EditorSection; label: string }> = [
    { id: 'basic', label: ape.peTabBasic },
    { id: 'specs', label: fmt(ape.peTabSpecs, { count: draft.specs.length }) },
    { id: 'marketing', label: ape.peTabMarketing },
    { id: 'content', label: ape.peTabContent },
    { id: 'forms', label: fmt(ape.peTabForms, { count: draft.faq.length + draft.custom_fields.length }) },
  ];

  const sectionSpinner = (
    <div className="py-12 flex items-center justify-center">
      <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="product-editor-title"
      className="acct-dialog acct-drawer transition-[max-width] duration-200"
      style={{ maxWidth: drawerMode === 'preview' ? 'min(96vw, 72rem)' : 'min(96vw, 52rem)' }}
    >
      <form onSubmit={handleSubmit} className="h-full flex flex-col">
        <ProductEditorHeader
          productId={draft.id}
          title={draft.title}
          isSuperAdmin={isSuperAdmin}
          drawerMode={drawerMode}
          aiOpen={aiOpen}
          onToggleAi={handleToggleAi}
          onChangeMode={setDrawerMode}
          onClose={handleClose}
          onPrefetchAi={handlePrefetchAi}
          onPrefetchPreview={handlePrefetchPreview}
        />

        {drawerMode === 'edit' && (
          <div
            className="px-6 py-2.5 border-b flex items-center gap-1.5 overflow-x-auto shrink-0"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            {sectionTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onMouseEnter={() => prefetchEditorSection(t.id)}
                onFocus={() => prefetchEditorSection(t.id)}
                onClick={() => setSection(t.id)}
                className="px-3.5 py-1.5 rounded-full text-xs font-medium cursor-pointer whitespace-nowrap shrink-0 transition-colors"
                style={{
                  backgroundColor: section === t.id ? 'var(--accent)' : 'var(--bg-surface)',
                  color: section === t.id ? '#FAF9F5' : 'var(--ink-secondary)',
                  border: `1px solid ${section === t.id ? 'transparent' : 'var(--border-color)'}`,
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}

        {drawerMode === 'edit' ? (
          <div className="p-6 overflow-y-auto flex-1 space-y-5">
            {aiAppliedBanner && (
              <div
                className="p-3 rounded-xl border text-xs font-medium flex items-center justify-between gap-2"
                style={{
                  borderColor: 'var(--success)',
                  backgroundColor: 'var(--success-soft)',
                  color: 'var(--success)',
                }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  {aiAppliedBanner}
                </span>
                <button
                  type="button"
                  onClick={() => setAiAppliedBanner('')}
                  className="cursor-pointer opacity-75"
                  aria-label={m.closeBtnAria}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {isSuperAdmin && aiOpen && (
              <Suspense fallback={sectionSpinner}>
                <LazyProductAiAssistantPanel
                  draft={draft}
                  tagsText={tagsText}
                  categories={categories}
                  onClose={handleCloseAi}
                  onApply={handleAiApply}
                />
              </Suspense>
            )}

            {section === 'basic' && (
              <ProductBasicSection
                draft={draft}
                setDraft={setDraft}
                tagsText={tagsText}
                setTagsText={setTagsText}
                categories={categories}
                lowestTier={lowestTier}
                marginCheck={marginCheck}
              />
            )}

            {section === 'specs' && (
              <Suspense fallback={sectionSpinner}>
                <LazyProductSpecsSection
                  draft={draft}
                  setDraft={setDraft}
                  lowestTier={lowestTier}
                  isSuperAdmin={isSuperAdmin && draft.id === activeProductId}
                />
              </Suspense>
            )}

            {section === 'marketing' && (
              <Suspense fallback={sectionSpinner}>
                <LazyProductMarketingSection draft={draft} setDraft={setDraft} />
              </Suspense>
            )}

            {section === 'content' && (
              <Suspense fallback={sectionSpinner}>
                <LazyProductContentSection draft={draft} setDraft={setDraft} />
              </Suspense>
            )}

            {section === 'forms' && (
              <Suspense fallback={sectionSpinner}>
                <LazyProductFormsFaqSection draft={draft} setDraft={setDraft} />
              </Suspense>
            )}
          </div>
        ) : (
          previewComputed && (
            <Suspense
              fallback={<div className="flex-1 flex items-center justify-center">{sectionSpinner}</div>}
            >
              <LazyProductPreviewView
                bannerText={ape.pePreviewBanner}
                onBackToEdit={handleBackToEdit}
                productId={draft.id}
                categoryName={previewComputed.previewCategoryName}
                title={draft.title.trim() || ape.peUnnamedProd}
                subtitle={draft.subtitle}
                iconKey={draft.icon_key}
                accentColor={draft.accent_color}
                tags={previewComputed.previewTags}
                deliveryType={draft.delivery_type}
                warrantyType={draft.warranty_type}
                warrantyDays={draft.warranty_days}
                warrantySummary={draft.warranty_summary}
                totalStock={previewComputed.previewTotalStock}
                salesCount={liveProductMeta?.sales_count ?? 0}
                riskNotice={draft.risk_notice}
                detailHtml={draft.detail_markdown}
                emptyDetailHint={ape.pePreviewEmptyDetail}
                faq={draft.faq}
                customFields={draft.custom_fields}
                priceHeaderLabel={ape.pePreviewPriceHeader}
                specs={previewComputed.viewSpecs}
                activeSpecId={previewComputed.activeSpecId}
                onSelectSpec={setPreviewSpecId}
                fallbackBasePrice={draft.base_price}
                fallbackOriginalPrice={draft.original_price}
              />
            </Suspense>
          )
        )}

        <div
          className="px-4 sm:px-6 py-4 border-t flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0"
          style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-surface)' }}
        >
          <span className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {ape.peFooterHint}
          </span>
          <div className="flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={handleClose}
              className="shrink-0 px-4 py-2 rounded-xl text-xs font-medium border cursor-pointer"
              style={{ borderColor: 'var(--border-color)' }}
            >
              {ape.peCancelBtn}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              {draft.id ? ape.peSaveEditBtn : ape.pePublishNewBtn}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
