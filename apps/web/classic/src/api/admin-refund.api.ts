import { z } from 'zod';
import { api } from '../../../shop';
import { session } from './orders.api';

const policy = z.object({ mode: z.enum(['automatic', 'manual']), version: z.int().nonnegative() });

export type RefundMode = 'manual' | 'automatic';
const detail = z.object({ id: z.uuid(), state: z.string(), refundable: z.boolean() });
const cents = z.string().regex(/^\d+$/);
const funds = z.object({
  order: z.object({
    id: z.uuid(),
    state: z.string(),
    price: cents,
    external: cents,
    wallet: cents,
    promo: cents,
    provider: z.enum(['stripe', 'epay', 'alipay', 'usdt']).nullable(),
    receipt: z.uuid().nullable(),
    returnState: z.string().nullable(),
  }),
});
export type RefundCommand = { action: 'request' | 'start' | 'query'; reason: string };
export type RefundView = Awaited<ReturnType<typeof getOrderRefund>>;

// 先核对订单及资金明细，两次快照不一致时不允许提交。
async function getOrderRefund(orderNo: string, token = session()) {
  const id = z.uuid().parse(orderNo);
  const item = await api(detail, token, `/manage/orders/${id}`);
  const { order } = await api(funds, token, `/manage/desk/orders/${id}`);
  if (
    order.id !== id ||
    item.id !== id ||
    item.state !== order.state ||
    BigInt(order.price) !== BigInt(order.wallet) + BigInt(order.promo) + BigInt(order.external) ||
    BigInt(order.external) > 0 !== Boolean(order.provider && order.receipt)
  )
    throw new Error('STALE');
  return { ...order, refundable: item.refundable };
}

export const adminRefundApi = {
  checkProof: (id: string, proof: FormData) =>
    api(z.object({ matched: z.boolean() }), session(), `/finance/refund-proof/${z.uuid().parse(id)}`, {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(proof.entries())),
    }),
  getRefundPolicy: () => api(policy, session(), '/finance/refund-policy'),
  saveRefundPolicy: (mode: RefundMode, version: number) =>
    api(policy, session(), '/finance/refund-policy', {
      method: 'POST',
      body: JSON.stringify({ mode, version }),
    }),
  getOrderRefund,
  async refundOrder(orderNo: string, command: RefundCommand) {
    const token = session();
    const order = await getOrderRefund(orderNo, token);
    const { provider, receipt, returnState } = order;
    const { action, reason } = command;
    const ok = z.object({ ok: z.literal(true) });
    const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
    if (action === 'request') {
      if (!order.refundable || order.state !== 'reserved') throw new Error('ORDER_FINAL');
      await api(ok, token, `/manage/orders/${order.id}/refund`, post({ reason }));
    } else {
      if (!['refunded', 'revoked'].includes(order.state) || !provider || !receipt) throw new Error('INVALID');
      if (action === 'start' && returnState !== 'waiting') throw new Error('ORDER_FINAL');
      if (action === 'query' && !['unknown', 'pending', 'channel'].includes(returnState ?? ''))
        throw new Error('ORDER_FINAL');
      if (provider === 'usdt') {
        if (action === 'start') await api(ok, token, '/usdt/refund', post({ id: receipt }));
      } else {
        const operation = action === 'start' ? 'start' : 'check';
        await api(
          z.object({ state: z.string() }),
          token,
          `/returns/${receipt}/${operation}?provider=${provider}`,
          post(action === 'start' ? { reason } : {})
        );
      }
    }
    return getOrderRefund(orderNo, token);
  },
};
