export type PricingMethod = 'fixed' | 'markup' | 'margin';

const limit = 999999999999n;
export function decimal(cents: string | bigint) {
  const value = BigInt(cents);
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
}
export function minorUnits(value: string) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(value.trim());
  return match ? BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')) : undefined;
}
// 加价率以成本为基数，毛利率以售价为基数。向上取整到分，避免低于目标。
export function shelfPrice(cost: string, method: PricingMethod, value: string) {
  const input = minorUnits(value),
    basis = BigInt(cost);
  if (input === undefined || (method === 'margin' && input >= 10000n)) return;
  const denominator = method === 'margin' ? 10000n - input : 10000n;
  const numerator = basis * (method === 'markup' ? 10000n + input : 10000n);
  const price = method === 'fixed' ? input : (numerator + denominator - 1n) / denominator;
  if (price >= basis && price > 0n && price <= limit) return price;
}
