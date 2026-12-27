import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { installFx } from '../../apps/api/fx.ts';
import type { Actor } from '../store/index.ts';
import { createSource } from './index.ts';
import { feed, reference } from './quote.ts';

const url = 'https://rates.example.org/latest';
const asOf = '2026-12-27T00:00:00Z';
const rates = { USD: '0.14', JPY: '21.8' };
const fixture = { base: 'CNY', asOf, rates };
it('外币只生成文本，保留大整数与十进制半分边界精度', () => {
  expect(reference('1', 'USD', '0.499999999999')).toBe('USD 0.00');
  expect(reference('1', 'USD', '0.500000000000')).toBe('USD 0.01');
  expect(reference('500', 'JPY', '21.9')).toBe('JPY 110');
  expect(reference('500', 'KRW', '21.899999999999')).toBe('KRW 109');
  expect(reference('9223372036854775807', 'TWD', '4.5')).toBe('TWD 415051741658464911.32');
  expect(() => reference('1', 'EUR', '1e2')).toThrow();
});
it('无配置不访问外部，拒绝不安全地址、错误时效和异常汇率', async () => {
  const fetcher = vi.fn(async () => Response.json(fixture));
  expect(await createSource('', '', fetcher)()).toEqual({ status: 'off' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(() => createSource('http://rates.example.org')).toThrow();
  expect(() => createSource(url, '604801')).toThrow();
  for (const patch of [
    { base: 'USD' },
    { asOf: '2026-12-27T00:01:00Z' },
    { asOf: '2026-12-26T23:59:00Z' },
    { rates: { USD: 1 } },
    { rates: { USD: '0' } },
    { rates: { CNY: '1' } },
  ]) {
    const read = createSource(
      url,
      '60',
      async () => Response.json({ ...fixture, ...patch }),
      () => Date.parse(asOf)
    );
    expect(await read()).toEqual({ status: 'unavailable' });
  }
});
it('公开接口并发共用缓存，刷新失败不续期，过期不再返回费率', async () => {
  let now = Date.parse(asOf);
  const fetcher = vi.fn(async () => Response.json(fixture));
  const read = createSource(url, '60', fetcher, () => now);
  const app = new Hono<{ Variables: { actor: Actor } }>();
  installFx(app, read);
  const get = async () => feed.parse(await (await app.request('/api/fx')).json());
  const [data] = await Promise.all([get(), get(), get()]);
  expect(data).toEqual({ status: 'ready', quote: fixture, remainingMs: 60000 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  now += 30000;
  fetcher.mockRejectedValue(new Error('模拟超时'));
  expect(await get()).toMatchObject({ remainingMs: 30000 });
  now += 30000;
  expect(await get()).toEqual({ status: 'unavailable' });
  await get();
  expect(fetcher).toHaveBeenCalledTimes(3);
});
