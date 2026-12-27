import { expect, it } from 'vitest';
import { findOffer, paths } from './find';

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
it('多语标题、标签、分层分类与库存组合筛选，只从已知目录选品', () => {
  const product = {
    ...item,
    tags: ['办公', 'Mac'],
    category: '软件/办公',
    translations: { ja: { title: 'ライセンス', description: '一年間', category: 'ソフト' } },
  };
  expect(findOffer('请帮我找 ライセンス 办公 有货 预算 13')(product)).toBe(true);
  expect(findOffer('show me mac in stock budget 12.9')(product)).toBe(true);
  expect(findOffer('Mac 库存至少 2')(product)).toBe(false);
  expect(findOffer('预算 100 元 不存在')(product)).toBe(false);
  expect(findOffer('仅有货')({ ...product, available: 0 })).toBe(false);
  expect(paths('软件 / 效率 / 办公')).toEqual(['软件', '软件/效率', '软件/效率/办公']);
});
