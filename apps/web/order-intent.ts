import { z } from 'zod';
import { type BuyCommand, command, type Offer, type Order, order } from '../../packages/contracts/store.ts';
export type Action =
  | {
      kind: 'buy';
      item: Offer;
      form?: BuyCommand['form'];
      requestId: string;
      coupon?: string;
      promoCents?: string;
      expectedCents?: string;
    }
  | { kind: 'claim' | 'refund'; item: Order };

// 仅保存确认所需的商品、金额与原操作，不保存会话、卡密或领取结果。
const pendingBuy = command.extend({ title: z.string(), kind: z.enum(['license', 'card']) });
const pendingFinish = z.strictObject({
  kind: z.enum(['claim', 'refund']),
  item: order.extend({ state: z.literal('reserved') }),
});
export function readIntent(stored: string | null): Action | undefined {
  try {
    if (!stored) return;
    const value = JSON.parse(stored);
    if (value.kind === 'claim' || value.kind === 'refund') {
      const result = pendingFinish.parse(value);
      if (BigInt(result.item.promoCents ?? '0') > BigInt(result.item.price)) return;
      return result;
    }
    const { title, kind, instant, sku, expectedCents, requestId, coupon, promoCents } =
      pendingBuy.parse(value);
    if (BigInt(promoCents ?? '0') > BigInt(expectedCents)) return;
    return {
      kind: 'buy',
      item: { sku, title, kind, ...(instant ? { instant } : {}), price: expectedCents, available: 0 },
      requestId,
      coupon,
      promoCents,
      expectedCents,
    };
  } catch {
    return;
  }
}

export function pendingOrder(key: string) {
  try {
    return readIntent(sessionStorage.getItem(key));
  } catch {
    return;
  }
}

// 同一个确认快照用于充值后续购与网络重试，保证金额、优惠和请求号一致。
export function snapshot(cmd: Action) {
  if (cmd.kind !== 'buy') return { saved: JSON.stringify(pendingFinish.parse(cmd)), body: undefined };
  const body = command.parse({
    sku: cmd.item.sku,
    instant: cmd.item.instant || undefined,
    requestId: cmd.requestId,
    expectedCents: cmd.expectedCents ?? cmd.item.price,
    coupon: cmd.coupon,
    promoCents: cmd.promoCents,
  });
  return {
    body: cmd.form ? { ...body, form: cmd.form } : body,
    saved: JSON.stringify({ ...body, title: cmd.item.title, kind: cmd.item.kind }),
  };
}
