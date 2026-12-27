import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { readStatement, statementDigest } from './statements.ts';

const line = { merchant: 'shop', kind: 'payment' as const, receipt: 'first', cents: '123' };
const other = { ...line, receipt: 'second', cents: '456' };
test('逐行计算的对账摘要保持历史关账格式和行序无关性', () => {
  const canonical = [line, other].map((r) => JSON.stringify([r.merchant, r.kind, r.receipt, r.cents])).sort();
  const expected = (input: string[][]) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  expect(statementDigest([other, line], [])).toBe(expected([canonical, []]));
  expect(statementDigest([], [line, other])).toBe(expected([[], canonical]));
  expect(statementDigest([], [])).toBe(expected([[], []]));
  expect(statementDigest([line, other], [other, line])).toBe(expected([canonical, canonical]));
});

test('碎片化对账单在字节上限可读，超限取消并释放读取锁', async () => {
  const input = {
    tenant: '018f5177-423e-74d3-985a-8dd57afb180c',
    day: '2020-01-01',
    channel: 'stripe',
    complete: true,
    rows: [line],
  };
  const bytes = Buffer.from(JSON.stringify(input).padEnd(4000000));
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + 997));
      offset += 997;
    },
  });
  expect(await readStatement(body)).toEqual(input);
  expect(body.locked).toBe(false);
  let cancelled = false;
  const large = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.enqueue(Uint8Array.of(32));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(readStatement(large)).rejects.toThrow(RangeError);
  expect(cancelled).toBe(true);
  expect(large.locked).toBe(false);
});
