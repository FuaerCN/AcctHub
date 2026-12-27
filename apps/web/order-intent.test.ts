import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { command } from '../../packages/contracts/store.ts';
import { MAX_CENTS } from '../../packages/money/index.ts';
import { readIntent, snapshot } from './order-intent';

const item = { sku: randomUUID(), title: '商品', kind: 'card' as const, price: '1290', available: 2 };
const requestId = randomUUID();

it('续购与网络重试保持同一请求号、实付构成和折后价格', () => {
  const original = snapshot({
    kind: 'buy',
    item,
    requestId,
    coupon: 'save',
    expectedCents: '1190',
    promoCents: '200',
  });
  const restored = readIntent(original.saved);
  if (!restored) throw new Error('购买确认丢失');
  expect(snapshot(restored)).toEqual(original);
  expect(original.body).toEqual({
    sku: item.sku,
    requestId,
    coupon: 'SAVE',
    expectedCents: '1190',
    promoCents: '200',
  });
});
it('领取和退款只保留预留订单快照，不保存额外交付字段或重放终态', () => {
  const order = { ...item, id: randomUUID(), state: 'reserved' as const, delivery: '不应保存' };
  for (const kind of ['refund', 'claim'] as const) {
    const { saved } = snapshot({ kind, item: order });
    expect(saved).not.toContain('delivery');
    expect(readIntent(saved)).toMatchObject({ kind, item: { id: order.id } });
    expect(readIntent(JSON.stringify({ kind, item: { ...order, state: 'claimed' } }))).toBeUndefined();
    expect(readIntent(JSON.stringify({ kind, item: { ...order, promoCents: '1291' } }))).toBeUndefined();
  }
});
it('前后端购买命令均仅允许可冲正的正整数分，损坏草稿不能触发重放', () => {
  const base = { sku: item.sku, requestId };
  expect(command.safeParse({ ...base, expectedCents: String(MAX_CENTS) }).success).toBe(true);
  for (const expectedCents of ['0', '01', '-1', String(MAX_CENTS + 1n)]) {
    expect(command.safeParse({ ...base, expectedCents }).success).toBe(false);
    expect(
      readIntent(JSON.stringify({ ...base, title: item.title, kind: item.kind, expectedCents }))
    ).toBeUndefined();
  }
  expect(readIntent('{')).toBeUndefined();
});
