import type { Order } from '../../packages/contracts/store';

export type RefundSale = Pick<Order, 'id' | 'state' | 'price' | 'promoCents' | 'external'>;
type Entry = {
  orderId: string | null;
  cents: string;
  status: 'waiting' | 'processing' | 'failed' | 'returned' | 'wallet';
};

// 仅合计当前成交的整单退款。迟到款、重复付款和部分退款单独展示。
export function refundProgress(sale: RefundSale | undefined, entries: Entry[]) {
  if (!sale?.external || (sale.state !== 'refunded' && sale.state !== 'revoked')) return;
  const matching = entries.filter((row) => row.orderId === sale.id);
  if (matching.length !== 1 || matching[0].cents !== sale.external.cents) return;
  const { cents, status } = matching[0];
  const total = BigInt(sale.price),
    external = BigInt(cents),
    promo = BigInt(sale.promoCents ?? 0);
  const original = total - promo - external;
  if (original < 0n) return;
  const wallet = original + (status === 'wallet' ? external : 0n);
  const channel = status === 'returned' ? external : 0n;
  const settled = wallet + promo + channel;
  return { wallet, promo, channel, settled, outstanding: total - settled };
}
