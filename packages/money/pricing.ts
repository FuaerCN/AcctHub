import { MAX_CENTS } from './index.ts';

export const priceKinds = [
  'retail',
  'member',
  'reseller',
  'group',
  'bundle',
  'flash',
  'bulk',
  'pick',
  'secret',
] as const;
export type PriceKind = (typeof priceKinds)[number];

export function calculateSale(input: {
  kind: PriceKind;
  retail: bigint;
  unit: bigint;
  cost: bigint;
  discount?: bigint;
  premium?: bigint;
  credit?: bigint;
}) {
  const { kind, retail, unit, cost, discount = 0n, premium = 0n, credit = 0n } = input;
  const ordinary = kind === 'retail' || kind === 'member';
  if (
    !priceKinds.includes(kind) ||
    (!ordinary && (discount !== 0n || credit !== 0n)) ||
    (kind !== 'pick' && premium !== 0n) ||
    discount < 0n ||
    premium < 0n ||
    credit < 0n ||
    cost < 0n
  )
    return { error: 'INVALID' } as const;
  if (
    retail <= 0n ||
    retail > MAX_CENTS ||
    unit <= 0n ||
    unit > MAX_CENTS ||
    unit > retail + premium ||
    ((kind === 'pick' || kind === 'secret' || kind === 'retail') && unit !== retail + premium) ||
    ((kind === 'group' || kind === 'member') && unit >= retail)
  )
    return { error: 'PRICE_CHANGED' } as const;
  const price = unit - discount;
  if (price <= 0n || price < cost)
    return { error: discount ? 'UNAVAILABLE' : ordinary ? 'BELOW_COST' : 'PRICE_CHANGED' } as const;
  // 至少留一分钱走余额账本。消费金不计入可分佣毛利。
  const cap = price - (cost > 0n ? cost : 1n);
  if (credit > cap) return { error: 'PRICE_CHANGED' } as const;
  return {
    kind,
    retail: String(retail),
    price: String(price),
    discount: String(discount),
    premium: String(premium),
    cap,
    cash: price - credit,
    margin: price - credit - cost,
  } as const;
}
