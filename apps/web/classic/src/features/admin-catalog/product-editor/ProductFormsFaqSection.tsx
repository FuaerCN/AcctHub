/**
 * 商品自定义下单收集字段与常见问题 FAQ 编辑分区（独立懒加载子包，零富文本编辑器依赖）
 */

import { Plus, Trash2 } from 'lucide-react';
import type React from 'react';
import { memo } from 'react';
import { useAdminProductEditorI18n } from '../../../i18n/namespaces/admin-product-editor';
import type { EditableProduct } from './product-editor.types';

interface ProductFormsFaqSectionProps {
  draft: EditableProduct;
  setDraft: React.Dispatch<React.SetStateAction<EditableProduct | null>>;
}

export const ProductFormsFaqSection = memo(function ProductFormsFaqSection({
  draft,
  setDraft,
}: ProductFormsFaqSectionProps) {
  const ape = useAdminProductEditorI18n();
  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold">{ape.peCustomFieldsTitle}</div>
            <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {ape.peCustomFieldsDesc}
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              setDraft((prev) =>
                prev
                  ? {
                      ...prev,
                      custom_fields: [
                        ...prev.custom_fields,
                        {
                          key: `field_${Date.now().toString(36)}`,
                          label: ape.peCustomDefaultLabel,
                          placeholder: 'name@example.com',
                          required: false,
                          type: 'text',
                        },
                      ],
                    }
                  : prev
              )
            }
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-medium cursor-pointer border"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            {ape.peAddFieldBtn}
          </button>
        </div>

        {draft.custom_fields.map((cf, idx) => (
          <div
            key={cf.key + idx}
            className="p-3.5 rounded-xl border grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <input
              aria-label={ape.peFieldLabelPh}
              placeholder={ape.peFieldLabelPh}
              value={cf.label}
              onChange={(e) => {
                const val = e.target.value;
                setDraft((prev) => {
                  if (!prev) return prev;
                  const next = [...prev.custom_fields];
                  next[idx] = { ...cf, label: val };
                  return { ...prev, custom_fields: next };
                });
              }}
              className="acct-input sm:col-span-5"
            />
            <input
              aria-label={ape.peFieldPlaceholderPh}
              placeholder={ape.peFieldPlaceholderPh}
              value={cf.placeholder || ''}
              onChange={(e) => {
                const val = e.target.value;
                setDraft((prev) => {
                  if (!prev) return prev;
                  const next = [...prev.custom_fields];
                  next[idx] = { ...cf, placeholder: val };
                  return { ...prev, custom_fields: next };
                });
              }}
              className="acct-input sm:col-span-4"
            />
            <label className="sm:col-span-2 inline-flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={Boolean(cf.required)}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setDraft((prev) => {
                    if (!prev) return prev;
                    const next = [...prev.custom_fields];
                    next[idx] = { ...cf, required: checked };
                    return { ...prev, custom_fields: next };
                  });
                }}
              />
              {ape.peFieldRequired}
            </label>
            <button
              type="button"
              onClick={() =>
                setDraft((prev) =>
                  prev ? { ...prev, custom_fields: prev.custom_fields.filter((_, i) => i !== idx) } : prev
                )
              }
              aria-label={ape.peRemoveFieldAria}
              title={ape.peRemoveFieldAria}
              className="sm:col-span-1 p-1.5 cursor-pointer justify-self-end"
              style={{ color: 'var(--danger)' }}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>

      <div className="space-y-3 pt-4 border-t" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold">{ape.peFaqTitle}</div>
          <button
            type="button"
            onClick={() =>
              setDraft((prev) =>
                prev ? { ...prev, faq: [...prev.faq, { q: ape.peFaqDefaultQ, a: ape.peFaqDefaultA }] } : prev
              )
            }
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-medium cursor-pointer border"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            {ape.peAddFaqBtn}
          </button>
        </div>

        {draft.faq.map((f, idx) => (
          <div
            key={idx}
            className="p-3.5 rounded-xl border space-y-2"
            style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div className="flex items-center gap-2">
              <input
                aria-label={ape.peFaqQPh}
                placeholder={ape.peFaqQPh}
                value={f.q}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraft((prev) => {
                    if (!prev) return prev;
                    const next = [...prev.faq];
                    next[idx] = { ...f, q: val };
                    return { ...prev, faq: next };
                  });
                }}
                className="acct-input flex-1"
              />
              <button
                type="button"
                onClick={() =>
                  setDraft((prev) => (prev ? { ...prev, faq: prev.faq.filter((_, i) => i !== idx) } : prev))
                }
                aria-label={ape.peRemoveFaqAria}
                title={ape.peRemoveFaqAria}
                className="p-1.5 cursor-pointer"
                style={{ color: 'var(--danger)' }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
            <textarea
              aria-label={ape.peFaqAPh}
              rows={2}
              placeholder={ape.peFaqAPh}
              value={f.a}
              onChange={(e) => {
                const val = e.target.value;
                setDraft((prev) => {
                  if (!prev) return prev;
                  const next = [...prev.faq];
                  next[idx] = { ...f, a: val };
                  return { ...prev, faq: next };
                });
              }}
              className="acct-input text-xs"
            />
          </div>
        ))}
      </div>
    </div>
  );
});

export default ProductFormsFaqSection;
