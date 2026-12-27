import { expect, it } from 'vitest';
import { MAX_CENTS } from './index.ts';
import { calculateSale } from './pricing.ts';

const item = { retail: 1000n, unit: 800n, cost: 400n };
it('会员价先扣券再抵消费金，现金支付保留成本和至少一分钱', () => {
  expect(calculateSale({ ...item, kind: 'member', discount: 100n, credit: 280n })).toEqual({
    kind: 'member',
    price: '700',
    retail: '1000',
    discount: '100',
    premium: '0',
    cap: 300n,
    cash: 420n,
    margin: 20n,
  });
  expect(calculateSale({ ...item, kind: 'member', discount: 401n }).error).toBe('UNAVAILABLE');
  expect(calculateSale({ ...item, kind: 'member', discount: 100n, credit: 301n }).error).toBe(
    'PRICE_CHANGED'
  );
  expect(calculateSale({ ...item, kind: 'member', cost: 0n, credit: 800n }).error).toBe('PRICE_CHANGED');
});
it('分销、团购、套装和独立活动不叠加券或消费金', () => {
  for (const kind of ['reseller', 'bundle', 'group', 'pick', 'secret', 'flash', 'bulk'] as const) {
    expect(calculateSale({ ...item, kind, credit: 1n }).error).toBe('INVALID');
    expect(calculateSale({ ...item, kind, discount: 1n }).error).toBe('INVALID');
  }
  expect(calculateSale({ ...item, kind: 'group', unit: item.retail }).error).toBe('PRICE_CHANGED');
  expect(calculateSale({ ...item, kind: 'bundle', unit: item.retail }).price).toBe('1000');
});
it('选号加价必须逐分匹配，超出账本范围或将加价用于其他渠道均拒绝', () => {
  expect(calculateSale({ ...item, kind: 'pick', unit: 1120n, premium: 120n }).price).toBe('1120');
  expect(calculateSale({ ...item, kind: 'pick', unit: 1100n, premium: 120n }).error).toBe('PRICE_CHANGED');
  expect(
    calculateSale({ ...item, kind: 'pick', retail: MAX_CENTS, unit: MAX_CENTS + 1n, premium: 1n }).error
  ).toBe('PRICE_CHANGED');
  expect(calculateSale({ ...item, kind: 'bulk', unit: 1120n, premium: 120n }).error).toBe('INVALID');
});
