import { z } from 'zod';
import { type BuyCommand, command } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import type { PaymentIntentInfo } from '../types';
import { startCheckout } from './direct-payment';
import type { CheckoutResult } from './orders.api';
import { shop } from './platform';

const credential = z.union([z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)]);
const receipt = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  email: z.email().max(254),
  token: credential,
  sku: z.uuid(),
  requestId: z.uuid().optional(),
});
export type GuestReceipt = z.infer<typeof receipt> & { payment_intent?: PaymentIntentInfo };
const key = 'accthub.guest.receipts.v1';
// 只在本次页面跳转中传递渠道返回值。刷新后根据结算编号重新向服务端取支付信息。
const livePayments = new Map<string, PaymentIntentInfo>();

export function guestReceipts(): GuestReceipt[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, 30).flatMap((row: unknown) => {
      const entry = receipt.safeParse(row);
      if (!entry.success) return [];
      const current = livePayments.get(entry.data.token);
      return [
        { ...entry.data, payment_intent: current?.biz_ref === entry.data.requestId ? current : undefined },
      ];
    });
  } catch {
    return [];
  }
}

export function saveGuestReceipt(input: GuestReceipt): void {
  const entry = receipt.parse(input);
  const rows = [
    entry,
    ...guestReceipts()
      .filter((row) => row.token !== entry.token)
      .map((row) => receipt.parse(row)),
  ].slice(0, 30);
  try {
    localStorage.setItem(key, JSON.stringify(rows));
    if (guestReceipts().every((row) => row.token !== entry.token)) throw new Error('STORAGE');
  } catch {
    throw new Error('STORAGE');
  }
  for (const token of livePayments.keys()) {
    if (!rows.some((row) => row.token === token)) livePayments.delete(token);
  }
  if (input.payment_intent) livePayments.set(entry.token, input.payment_intent);
}

export function guestPayment(token: string, command: BuyCommand, method: string): Promise<CheckoutResult> {
  return startCheckout(token, command, method);
}

export async function guestCheckout(input: {
  command: BuyCommand;
  method: string;
  secret: string;
  email: string;
  password?: string;
}) {
  if (input.method === 'balance') throw new Error('FORBIDDEN');
  const buy = command.parse(input.command);
  const slug = await shop();
  const draft = receipt.parse({
    slug,
    sku: buy.sku,
    token: input.secret,
    email: input.email.trim().toLowerCase(),
    requestId: buy.requestId,
  });
  const { token } = await api(z.object({ token: credential }), '', '/guest/start', {
    method: 'POST',
    body: JSON.stringify({
      slug,
      sku: draft.sku,
      email: draft.email,
      password: input.password || undefined,
      secret: draft.token,
    }),
  });
  if (z.uuid().safeParse(token).success && token !== draft.token) throw new Error('CONFLICT');
  const entry = { ...draft, token };
  // 必须先确认单笔凭据已落盘，再发起可能产生资金变动的操作。
  saveGuestReceipt(entry);
  const result = await guestPayment(token, buy, input.method);
  saveGuestReceipt({ ...entry, payment_intent: result.payment_intent });
  return entry;
}

export function forgetGuestReceipt(token: string) {
  localStorage.setItem(
    key,
    JSON.stringify(
      guestReceipts()
        .filter((r) => r.token !== token)
        .map((r) => receipt.parse(r))
    )
  );
  livePayments.delete(token);
}
