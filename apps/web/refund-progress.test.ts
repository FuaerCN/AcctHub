import { expect, it } from 'vitest';
import { type RefundSale, refundProgress } from './refund-progress';

it('整单退款仅将已确认的去向计入退回总额，消费金、钱包和渠道分别核算', () => {
  const sale: RefundSale = {
    id: 'order',
    state: 'refunded',
    price: '10000',
    promoCents: '500',
    external: { provider: 'alipay', cents: '7000' },
  };
  const route = { orderId: sale.id, cents: '7000', status: 'processing' as const };
  for (const status of ['waiting', 'processing', 'failed'] as const)
    expect(
      refundProgress(sale, [
        { ...route, status },
        { ...route, orderId: null, status: 'returned' },
      ])
    ).toEqual({
      settled: 3000n,
      outstanding: 7000n,
      wallet: 2500n,
      promo: 500n,
      channel: 0n,
    });
  expect(refundProgress(sale, [{ ...route, status: 'returned' }])).toMatchObject({
    settled: 10000n,
    outstanding: 0n,
    channel: 7000n,
  });
  expect(refundProgress(sale, [{ ...route, status: 'wallet' }])).toMatchObject({
    settled: 10000n,
    outstanding: 0n,
    wallet: 9500n,
    channel: 0n,
  });
  expect(refundProgress(sale, [{ ...route, orderId: null }])).toBeUndefined();
  expect(refundProgress(sale, [{ ...route, cents: '3000' }])).toBeUndefined();
  expect(refundProgress({ ...sale, state: 'claimed' }, [route])).toBeUndefined();
});
