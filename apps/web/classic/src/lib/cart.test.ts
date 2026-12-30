import { afterEach, expect, it, vi } from 'vitest';
import { cartItems, cartKey, markCartPending, readCart, resetCarts, updateCart } from './cart';

function setup() {
  const rows = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    setItem: (key: string, value: string) => rows.set(key, value),
    getItem: (key: string) => rows.get(key) ?? null,
    removeItem: (key: string) => rows.delete(key),
    key: (i: number) => [...rows.keys()][i],
    get length() {
      return rows.size;
    },
  });
  return rows;
}
afterEach(() => {
  vi.unstubAllGlobals();
});
it('逐单支付不串单，确认支付后只移除对应请求，取消不会移走其他商品', () => {
  setup();
  const key = cartKey('main', null),
    a = crypto.randomUUID(),
    b = crypto.randomUUID(),
    first = crypto.randomUUID(),
    second = crypto.randomUUID();
  for (const sku of [a, b, a]) updateCart(key, sku, 'add');
  expect(cartItems(readCart(key))).toEqual([{ sku: a }, { sku: b }]);
  expect(updateCart(key, a, 'pending', first)).toBe(true);
  expect(updateCart(key, a, 'pending', second)).toBe(false);
  expect(updateCart(key, b, 'pending', second)).toBe(true);
  expect(updateCart(key, b, 'release', second)).toBe(true);
  expect(updateCart(key, a, 'paid', second)).toBe(false);
  expect(cartItems(readCart(key))).toEqual([{ sku: a, requestId: first }, { sku: b }]);
  expect(updateCart(key, a, 'paid', first)).toBe(true);
  expect(cartItems(readCart(key))).toEqual([{ sku: b }]);
  expect(updateCart(key, a, 'paid', first)).toBe(false);
});
it('购物车按店与身份分隔，结束会话只清除购物车，不保留交易凭据', () => {
  const storage = setup(),
    sku = crypto.randomUUID(),
    member = { buyer: crypto.randomUUID() };
  const guest = cartKey('main', null),
    other = cartKey('other', null),
    own = cartKey('main', member);
  updateCart(guest, sku, 'add');
  expect(readCart(other)).toBe('[]');
  expect(readCart(own)).toBe('[]');
  expect(cartItems(JSON.stringify([{ sku, token: 'excluded', email: 'excluded' }]))).toEqual([{ sku }]);
  storage.set('theme', 'dark');
  resetCarts();
  expect([...storage.entries()]).toEqual([['theme', 'dark']]);
});

it('合并支付请求号整组写入，已占用或移除的商品不允许部分覆盖', () => {
  setup();
  const key = cartKey('shop', { buyer: crypto.randomUUID() });
  const lines = Array.from({ length: 3 }, () => ({
    sku: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
  }));
  for (const line of lines) expect(updateCart(key, line.sku, 'add')).toBe(true);
  expect(markCartPending(key, lines.slice(0, 2))).toBe(true);
  expect(markCartPending(key, [lines[2], lines[0]])).toBe(false);
  expect(cartItems(readCart(key))).toEqual([lines[0], lines[1], { sku: lines[2].sku }]);
});
