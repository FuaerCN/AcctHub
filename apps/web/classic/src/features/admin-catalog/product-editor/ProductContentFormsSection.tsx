/**
 * 商品图文详情与购前风控须知编辑分区（按需懒加载 RichTextEditor）
 */

import type React from 'react';
import { memo } from 'react';
import { RichTextEditor } from '../../../components/editor/RichTextEditor';
import { useAdminProductEditorI18n } from '../../../i18n/namespaces/admin-product-editor';
import type { EditableProduct } from './product-editor.types';

interface ProductContentSectionProps {
  draft: EditableProduct;
  setDraft: React.Dispatch<React.SetStateAction<EditableProduct | null>>;
}

export const ProductContentSection = memo(function ProductContentSection({
  draft,
  setDraft,
}: ProductContentSectionProps) {
  const ape = useAdminProductEditorI18n();
  return (
    <div className="space-y-4">
      <div>
        <div className="block text-xs font-semibold mb-1">{ape.peRiskNoticeLabel}</div>
        <textarea
          aria-label={ape.peRiskNoticeLabel}
          rows={3}
          value={draft.risk_notice}
          onChange={(e) => {
            const val = e.target.value;
            setDraft((prev) => (prev ? { ...prev, risk_notice: val } : prev));
          }}
          placeholder={ape.peRiskNoticePh}
          className="acct-input"
        />
      </div>

      <div>
        <div className="block text-xs font-semibold mb-1">{ape.peSummaryLabel}</div>
        <textarea
          aria-label={ape.peSummaryLabel}
          rows={2}
          value={draft.summary_markdown}
          onChange={(e) => {
            const val = e.target.value;
            setDraft((prev) => (prev ? { ...prev, summary_markdown: val } : prev));
          }}
          placeholder={ape.peSummaryPh}
          className="acct-input"
        />
      </div>

      <div>
        <div className="block text-xs font-semibold mb-1.5">{ape.peDetailLabel}</div>
        <RichTextEditor
          value={draft.detail_markdown}
          onChange={(html) => setDraft((prev) => (prev ? { ...prev, detail_markdown: html } : prev))}
          minHeight={300}
        />
      </div>
    </div>
  );
});

export default ProductContentSection;
