import { describe, expect, it } from 'vitest';
import { allocate, formatCny, MAX_CENTS, parseCny, quote } from './index';

describe('人民币整数分', () => {
  it('大额及其冲正金额可无损往返', () => {
    for (const n of [0n, 1n, -1n, 10n, 100n, 9007199254740993n, MAX_CENTS, -MAX_CENTS]) {
      expect(parseCny(formatCny(n))).toBe(n);
    }
    expect(formatCny(parseCny('3.1'))).toBe('3.10');
    expect(formatCny(parseCny('-0'))).toBe('0.00');
    expect(formatCny(-1n)).toBe('-0.01');
  });

  it('拒绝含糊输入、超精度与溢出', () => {
    for (const raw of [
      '',
      ' 1',
      '01',
      '.1',
      '2.',
      '1.005',
      '1e2',
      'NaN',
      'Infinity',
      '92233720368547758.08',
    ]) {
      expect(() => parseCny(raw)).toThrow(RangeError);
    }
    expect(() => formatCny(-MAX_CENTS - 1n)).toThrow(RangeError);
  });

  it('半分按件进位，乘法中间值允许超过存储范围', () => {
    expect(quote(201n, 5000, 10)).toEqual({ unit: 101n, total: 1010n });
    expect(quote(201n, 4999, 10)).toEqual({ unit: 100n, total: 1000n });
    expect(quote(MAX_CENTS, 10000, 1).total).toBe(MAX_CENTS);
    expect(() => quote(MAX_CENTS, 10000, 2)).toThrow(RangeError);
  });

  it('拒绝无效成交条件', () => {
    for (const count of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => quote(100n, 10000, count)).toThrow(RangeError);
    }
    for (const rate of [-1, 0, 1.5, NaN, Infinity, 10001]) {
      expect(() => quote(100n, rate, 1)).toThrow(RangeError);
    }
    expect(() => quote(1n, 4999, 1)).toThrow(RangeError);
    expect(() => quote(0n, 10000, 1)).toThrow(RangeError);
  });
});

describe('尾差分配', () => {
  const recipients = ['b', 'a', 'c'].map((key) => ({ key, weight: 1n }));
  it('同余数按稳定键分配', () => {
    expect(allocate(10000n, recipients)).toEqual([
      { key: 'a', cents: 3334n },
      { key: 'b', cents: 3333n },
      { key: 'c', cents: 3333n },
    ]);
  });

  it('余数优先，零权重不参与，乱序重算仍然守恒', () => {
    const weighted = [
      { key: 'b', weight: 2n },
      { key: 'a', weight: 1n },
      { key: 'c', weight: 0n },
    ];
    expect(allocate(1n, weighted)[0]).toEqual({ key: 'b', cents: 1n });
    for (const n of [...Array.from({ length: 100 }, (_, i) => BigInt(i)), MAX_CENTS]) {
      const shares = allocate(n, weighted);
      expect(shares).toEqual(allocate(n, [...weighted].reverse()));
      expect(shares.reduce((sum, row) => sum + row.cents, 0n)).toBe(n);
      expect(shares.find((row) => row.key === 'c')?.cents).toBe(0n);
    }
  });

  it('拒绝非法权重和重复受益人', () => {
    expect(() => allocate(-1n, recipients)).toThrow(RangeError);
    expect(() => allocate(10n, [])).toThrow(RangeError);
    expect(() => allocate(10n, [...recipients, recipients[0]])).toThrow(RangeError);
    for (const weight of [0n, -1n]) {
      expect(() => allocate(10n, [{ key: 'a', weight }])).toThrow(RangeError);
    }
  });
});
