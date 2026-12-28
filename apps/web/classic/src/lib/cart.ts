import { z } from 'zod';

// 每个标签页按店铺和登录身份分隔，只保留 SKU 和服务端请求号。
const prefix = 'accthub.cart.';
const schema = z.array(z.object({ sku: z.uuid(), requestId: z.uuid().optional() })).max(50);
export type CartItem = z.infer<typeof schema>[number];
export function cartKey(slug: string | null | undefined, user: { buyer?: string } | null) {
  if (!slug || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(slug) || (user && !user.buyer)) return '';
  return `${prefix}${slug}.${user?.buyer ?? 'guest'}`;
}
const listeners = new Set<() => void>();
export function subscribeCart(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function notify() {
  for (const fn of listeners) fn();
}
export function readCart(key: string) {
  try {
    return key ? (sessionStorage.getItem(key) ?? '[]') : '[]';
  } catch {
    return '[]';
  }
}
export function cartItems(raw: string) {
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    return [];
  }
}
export function updateCart(
  key: string,
  sku: string,
  action: 'add' | 'remove' | 'pending' | 'paid' | 'release',
  requestId?: string
) {
  if (!key) return false;
  const rows = cartItems(readCart(key)),
    index = rows.findIndex((x) => x.sku === sku);
  if (action === 'add') {
    if (index >= 0) return true;
    rows.push({ sku });
  } else {
    if (index < 0) return false;
    const row = rows[index];
    if (action === 'pending') {
      if (!requestId || (row.requestId && row.requestId !== requestId)) return false;
      row.requestId = requestId;
    } else {
      if (row.requestId !== requestId) return false;
      if (action === 'release') delete row.requestId;
      else rows.splice(index, 1);
    }
  }
  try {
    const saved = JSON.stringify(schema.parse(rows));
    if (rows.length) sessionStorage.setItem(key, saved);
    else sessionStorage.removeItem(key);
    notify();
    return readCart(key) === saved;
  } catch {
    return false;
  }
}
export function resetCarts() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
    notify();
  } catch {
    return;
  }
}
