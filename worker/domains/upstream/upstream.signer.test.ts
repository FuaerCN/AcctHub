import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../env';
import { fetchFromUpstreamAdapter } from './upstream.catalog.adapter';
import { placeUpstreamOrder } from './upstream.order.adapter';
import {
  buildSortedSignString,
  calculateLocalSellPrice,
  encryptOptionalSecret,
  getByPath,
  interpolateTemplate,
  signUpstreamParams,
  upstreamFetch,
} from './upstream.signer';
import type { UpstreamSourceRow } from './upstream.types';

describe('worker/domains/upstream/upstream.signer', () => {
  it('[S22] sends custom-body catalog authentication in a POST body', async () => {
    const env = { APP_ENV: 'test' } as Env;
    const source = {
      id: 1,
      base_url: 'https://supplier.example.test/catalog',
      auth_mode: 'custom_body',
      adapter_type: 'accthub_v1',
      api_key_enc: await encryptOptionalSecret(env, 'fixture-credential'),
    } as UpstreamSourceRow;
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ products: [] }));
    try {
      await fetchFromUpstreamAdapter(env, source);
      const [url, init] = transport.mock.calls[0];
      expect(new URL(String(url)).search).toBe('');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ api_key: 'fixture-credential' });
    } finally {
      transport.mockRestore();
    }
  });
  it('builds deterministic sorted signature payloads and signs MD5 / HMAC-SHA256', async () => {
    const base = buildSortedSignString({ b: '2', a: '1', sign: 'ignored', empty: '' }, 'mysecret');
    expect(base).toBe('a=1&b=2&key=mysecret');

    const md5Sig = await signUpstreamParams('acgfaka_sign', { b: '2', a: '1' }, 'mysecret');
    expect(md5Sig).toHaveLength(32);

    const hmacSig = await signUpstreamParams('hmac_sha256', { b: '2', a: '1' }, 'mysecret');
    expect(hmacSig).toHaveLength(64);
  });

  it('resolves deep dot-paths and interpolates typed template variables', () => {
    const obj = { data: { order: { cards: ['C1', 'C2'] } } };
    expect(getByPath(obj, 'data.order.cards')).toEqual(['C1', 'C2']);
    expect(getByPath(obj, 'data.missing')).toBeUndefined();

    const rendered = interpolateTemplate(
      { qty: '{{quantity}}', memo: 'Order {{out_trade_no}}' },
      { quantity: 3, out_trade_no: 'AH001' }
    );
    expect(rendered).toEqual({ qty: 3, memo: 'Order AH001' });
  });

  it('enforces anti-loss safe floor and point9 rounding rules', () => {
    expect(calculateLocalSellPrice(50, { markup_percent: 20, rounding: 'point9' })).toBe(60.9);
    // Floor higher than standard markup -> must lift to safe floor with point9 rounding
    expect(calculateLocalSellPrice(50, { markup_percent: 10, rounding: 'point9' }, 69.45)).toBe(69.9);
    expect(calculateLocalSellPrice(50, { markup_percent: 10, rounding: 'integer' }, 69.45)).toBe(70);
  });

  it('uses redirect: manual for direct & relay upstreamFetch, rejects 302 and enforces SSRF guard', async () => {
    const env = { APP_ENV: 'test', SANDBOX_MODE: 'false' } as Env;
    const baseSource = {
      id: 1,
      name: 'Supplier',
      adapter_type: 'accthub_v1',
      base_url: 'https://supplier.example.test',
      auth_mode: 'header_bearer',
      proxy_relay_url: '',
    } as UpstreamSourceRow;

    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/x' } }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    try {
      // 1. 直连请求必须使用 redirect: 'manual'
      const directRes = await upstreamFetch(env, baseSource, 'https://supplier.example.test/api/test', {
        method: 'GET',
      });
      expect(directRes.ok).toBe(true);
      expect(transport.mock.calls[0]?.[1]?.redirect).toBe('manual');

      // 2. 直连返回 302 重定向时显式拒绝
      const redirectRes = await upstreamFetch(env, baseSource, 'https://supplier.example.test/api/test');
      expect(redirectRes.ok).toBe(false);
      expect(redirectRes.status).toBe(302);
      expect((redirectRes.json as { error?: string }).error).toContain('重定向');

      // 3. 中继请求同样使用 redirect: 'manual'
      const relayRes = await upstreamFetch(
        env,
        { ...baseSource, proxy_relay_url: 'https://relay.example.test/forward' },
        'https://supplier.example.test/api/test'
      );
      expect(relayRes.ok).toBe(true);
      expect(transport.mock.calls[2]?.[1]?.redirect).toBe('manual');

      // 4. 拦截内网 targetUrl 与内网 proxy_relay_url（不会发出请求）
      const callsBeforeSsrf = transport.mock.calls.length;
      await expect(upstreamFetch(env, baseSource, 'http://127.0.0.1:8080/internal')).rejects.toThrow(
        /安全拦截/
      );
      await expect(
        upstreamFetch(
          env,
          { ...baseSource, proxy_relay_url: 'http://169.254.169.254/latest/meta-data' },
          'https://supplier.example.test/api/test'
        )
      ).rejects.toThrow(/安全拦截/);
      expect(transport).toHaveBeenCalledTimes(callsBeforeSsrf);

      // 5. placeUpstreamOrder 遇到内网 SSRF 地址直接判定 failed 而非 timeout_unknown
      const orderRes = await placeUpstreamOrder(
        env,
        {
          ...baseSource,
          order_url: 'http://10.0.0.8/api/order',
        },
        {
          upstreamItemId: 'ITEM-1',
          quantity: 1,
          outTradeNo: 'OUT-SSRF-1',
        }
      );
      expect(orderRes.status).toBe('failed');
      expect(orderRes.errorMessage).toContain('安全拦截');
      expect(transport).toHaveBeenCalledTimes(callsBeforeSsrf);

      // 6. 非 HTTP(S) proxy_relay_url（如 ftp://127.0.0.1/relay）禁止静默跳过中继直连，必须抛出 VALIDATION_ERROR 并判定 failed
      await expect(
        upstreamFetch(
          env,
          { ...baseSource, proxy_relay_url: 'ftp://127.0.0.1/relay' },
          'https://supplier.example.test/api/test'
        )
      ).rejects.toThrow(/仅支持 https:\/\/ 或 http:\/\//);

      const badRelayOrder = await placeUpstreamOrder(
        env,
        {
          ...baseSource,
          order_url: 'https://supplier.example.test/api/order',
          proxy_relay_url: 'ftp://127.0.0.1/relay',
        },
        {
          upstreamItemId: 'ITEM-2',
          quantity: 1,
          outTradeNo: 'OUT-BAD-RELAY-1',
        }
      );
      expect(badRelayOrder.status).toBe('failed');
      expect(badRelayOrder.errorMessage).toContain('http://');
      expect(transport).toHaveBeenCalledTimes(callsBeforeSsrf);
    } finally {
      transport.mockRestore();
    }
  });
});
