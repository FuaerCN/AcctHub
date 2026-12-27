import { expect, it } from 'vitest';
import { findOffer } from './find';

const item = {
  title: 'Pro 2026',
  sku: 'x',
  kind: 'license',
  price: '1290',
  available: 1,
  variant: '一年',
} as const;
it('规格和标题可以分别命中不同关键词，型号数字保持原样', () => {
  expect(findOffer('一年 ＰＲＯ 2026')(item)).toBe(true);
  expect(findOffer('pro 2025')(item)).toBe(false);
});
it('预算按人民币分比较，输入异常不自动舍入', () => {
  for (const q of ['预算 12.90 元', '預算：12.9', 'up to CNY 12.90', '予算 13', '예산 13', 'pro ≤12.90'])
    expect(findOffer(q)(item)).toBe(true);
  for (const q of ['预算 12.89', 'budget 12.899', '<=999999999999999999999999'])
    expect(findOffer(q)(item)).toBe(false);
});
