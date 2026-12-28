import { expect, it } from 'vitest';
import { previewRefund, refundedRoutes } from './refund-split';

const view = {
  total: '10000',
  wallet: '3000',
  channel: '7000',
  held: '0',
  refunded: '0',
  available: '10000',
};
it('分次退款按累计金额分摊，失败与在途款不显示为到账', () => {
  const paid = refundedRoutes([
    { wallet: '1500', channel: '3500', state: 'succeeded' },
    { wallet: '1500', channel: '3500', state: 'failed' },
    { wallet: '1500', channel: '3500', state: 'pending' },
  ]);
  expect(paid).toEqual({ wallet: 1500n, channel: 3500n });
  expect(previewRefund({ ...view, refunded: '5000', available: '5000' }, paid, 5000n)).toEqual(paid);
  expect(previewRefund({ ...view, refunded: '5000', available: '5000' }, paid, 5001n)).toBeUndefined();
  expect(previewRefund({ ...view, refunded: '5000', held: '1' }, paid, 100n)).toBeUndefined();
});
it('按分处理不整除的退款比例，尾款回原渠道', () => {
  const first = previewRefund(view, refundedRoutes([]), 1n);
  expect(first).toEqual({ wallet: 1n, channel: 0n });
  expect(
    previewRefund({ ...view, refunded: '1', available: '9999' }, { wallet: 1n, channel: 0n }, 9999n)
  ).toEqual({ wallet: 2999n, channel: 7000n });
  expect(previewRefund(view, { wallet: 1n, channel: 0n }, 9999n)).toBeUndefined();
});
