import type { RefundSummary } from '../api/partial-refunds';

type Entry = Pick<RefundSummary['history'][number], 'wallet' | 'channel' | 'state'>;
export function refundedRoutes(rows: Entry[]) {
  let wallet = 0n,
    channel = 0n;
  for (const r of rows) {
    if (r.state !== 'succeeded') continue;
    wallet += BigInt(r.wallet);
    channel += BigInt(r.channel);
  }
  return { wallet, channel };
}

// 以累计退款为基数，最后一笔补齐尾差。这里只生成确认预览，实际金额由服务端核算。
export function previewRefund(
  view: Pick<RefundSummary, 'total' | 'wallet' | 'channel' | 'available' | 'held' | 'refunded'>,
  paid: { wallet: bigint; channel: bigint },
  amount: bigint | undefined
) {
  const total = BigInt(view.total),
    refunded = BigInt(view.refunded),
    channel = BigInt(view.channel);
  if (
    !amount ||
    amount < 0n ||
    amount > BigInt(view.available) ||
    total <= 0n ||
    refunded + amount > total ||
    BigInt(view.wallet) + channel !== total ||
    paid.wallet + paid.channel !== refunded ||
    BigInt(view.held) !== 0n
  )
    return;
  const external = ((refunded + amount) * channel) / total - paid.channel;
  const wallet = amount - external;
  if (
    wallet < 0n ||
    external < 0n ||
    paid.wallet + wallet > BigInt(view.wallet) ||
    paid.channel + external > channel
  )
    return;
  return { wallet, channel: external };
}
