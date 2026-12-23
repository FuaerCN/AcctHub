import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ProductMarketingSection,
  parseDateTimeLocalToIso,
  toDateTimeLocalValue,
} from './ProductMarketingSection';
import type { EditableProduct } from './product-editor.types';

vi.mock('../../../i18n/namespaces/commerce', async () => {
  const { commerceZhCN } = await import('../../../i18n/namespaces/commerce/zh-CN');
  return { useCommerceI18n: () => commerceZhCN };
});

vi.mock('../../../i18n/namespaces/extensions', async () => {
  const { extensionsZhCN } = await import('../../../i18n/namespaces/extensions/zh-CN');
  return { useExtensionsI18n: () => extensionsZhCN };
});

function buildFixtureDraft(overrides: Partial<EditableProduct> = {}): EditableProduct {
  return {
    id: 1,
    category_id: 1,
    slug: 'test-product',
    title: '测试商品',
    title_en: 'Test Product',
    subtitle: '',
    subtitle_en: '',
    icon_key: 'sparkles',
    accent_color: '#D97757',
    delivery_type: 'auto',
    tags: [],
    base_price: 50,
    original_price: null,
    cost_price: 30,
    stock_mode: 'cards',
    manual_stock: 0,
    seat_total: 5,
    seat_used: 0,
    summary_markdown: '',
    detail_markdown: '',
    risk_notice: '',
    warranty_type: 'none',
    warranty_days: 0,
    warranty_summary: '',
    faq: [],
    custom_fields: [],
    specs: [],
    is_featured: 0,
    is_active: 1,
    sort_order: 0,
    flash_sale_start_at: '',
    flash_sale_end_at: '',
    flash_sale_limit: 0,
    bundle_items: [],
    group_buy_enabled: false,
    group_buy_size: 2,
    group_buy_price: null,
    group_buy_hours: 24,
    allow_card_selection: false,
    card_select_fee: 0,
    ...overrides,
  };
}

describe('ProductMarketingSection 日期安全解析与防崩溃测试', () => {
  it('空串或非法 datetime-local 输入不抛 RangeError', () => {
    expect(parseDateTimeLocalToIso('')).toBe('');
    expect(parseDateTimeLocalToIso('   ')).toBe('');
    expect(parseDateTimeLocalToIso('invalid-date-string')).toBeNull();
    expect(parseDateTimeLocalToIso('2026-99-99T25:99')).toBeNull();
    const validIso = parseDateTimeLocalToIso('2026-12-01T10:30');
    expect(validIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('空串或非法存储时间回显时不抛 RangeError', () => {
    expect(toDateTimeLocalValue('')).toBe('');
    expect(toDateTimeLocalValue('not-a-valid-date')).toBe('not-a-valid-date');
    expect(toDateTimeLocalValue('2026-12-01T10:30')).toBe('2026-12-01T10:30');
  });

  it('包含空串与非法闪购起止时间时组件可正常渲染不崩溃', () => {
    const html = renderToStaticMarkup(
      <ProductMarketingSection
        draft={buildFixtureDraft({
          flash_sale_start_at: '',
          flash_sale_end_at: 'corrupted-date',
        })}
        setDraft={vi.fn()}
      />
    );
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain('corrupted-date');
  });
});
