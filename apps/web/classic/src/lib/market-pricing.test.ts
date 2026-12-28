import { expect, it } from 'vitest';
import { decimal, minorUnits, shelfPrice } from './market-pricing';

it('跨店选品区分加价率和毛利率，不因小数舍入而亏损', () => {
  expect(shelfPrice('1000', 'markup', '25')).toBe(1250n);
  expect(shelfPrice('1000', 'margin', '25')).toBe(1334n);
  expect(shelfPrice('1000', 'margin', '100')).toBeUndefined();
  expect(shelfPrice('1000', 'fixed', '9.99')).toBeUndefined();
  expect(shelfPrice('1000', 'fixed', '10.00')).toBe(1000n);
  expect(shelfPrice('999999999999', 'markup', '0.01')).toBeUndefined();
  expect(shelfPrice('1', 'margin', '0.01')).toBe(2n);
  expect(minorUnits('1e6')).toBeUndefined();
  expect(minorUnits('2.499')).toBeUndefined();
  expect(decimal(105n)).toBe('1.05');
});
