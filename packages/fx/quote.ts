import { z } from 'zod';

export const currencies = ['USD', 'EUR', 'HKD', 'TWD', 'JPY', 'KRW'] as const;
export type Currency = (typeof currencies)[number];
const rate = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,12})?$/)
  .refine((v) => /[1-9]/.test(v));
export const quote = z.strictObject({
  base: z.literal('CNY'),
  asOf: z.iso.datetime(),
  rates: z.partialRecord(z.enum(currencies), rate).refine((r) => Object.keys(r).length > 0),
});
export const feed = z.discriminatedUnion('status', [
  z.object({ status: z.literal('off') }),
  z.object({ status: z.literal('unavailable') }),
  z.object({ status: z.literal('ready'), quote, remainingMs: z.int().positive().max(604800000) }),
]);

// 外币最小单位四舍五入，只生成参考文本。源金额与十进制汇率从不经过浮点运算。
export function reference(cents: string, code: Currency, decimal: string) {
  if (!/^\d{1,19}$/.test(cents)) throw new RangeError('人民币分值无效');
  const [whole, fraction = ''] = rate.parse(decimal).split('.');
  const unit = code === 'JPY' || code === 'KRW' ? 1n : 100n;
  const scale = 100n * 10n ** BigInt(fraction.length);
  const amount = (BigInt(cents) * BigInt(whole + fraction) * unit + scale / 2n) / scale;
  const value = unit === 1n ? String(amount) : `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
  return `${code} ${value}`;
}
