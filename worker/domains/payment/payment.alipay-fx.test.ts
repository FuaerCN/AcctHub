import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestD1Database } from '../../../tests/integration/helpers/test-d1';
import { siteSettings } from '../../db/schema/index';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import {
  buildAlipaySignContent,
  createAlipayFaceToFaceSession,
  signAlipayRsa2,
  verifyAlipayRsa2Callback,
} from './payment.alipay';
import {
  fetchLiveRatesFromPublicApis,
  loadCachedFxSnapshot,
  syncLiveExchangeRates,
  validateFxRateWithinGuard,
} from './payment.fx';

function arrayBufferToPem(buf: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join('\n') || b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

describe('支付宝当面付 Web Crypto RSA2 与实时汇率安全熔断单测', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signAlipayRsa2 与 verifyAlipayRsa2Callback 对官方异步回调验签与防篡改完全准确', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;

    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const privatePem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');
    const publicPem = arrayBufferToPem(spki, 'PUBLIC KEY');

    const notifyParams: Record<string, string> = {
      app_id: '2021000123456789',
      out_trade_no: 'PAY202611210001',
      trade_no: '202611212200140001001',
      trade_status: 'TRADE_SUCCESS',
      total_amount: '99.00',
      sign_type: 'RSA2',
    };

    // 按支付宝回调规范，验签不含 sign_type
    const { sign_type: _omit, ...toSign } = notifyParams;
    notifyParams.sign = await signAlipayRsa2(toSign, privatePem);

    const ok = await verifyAlipayRsa2Callback(notifyParams, publicPem);
    expect(ok.valid).toBe(true);

    // 篡改金额后必须验签失败
    const tampered = await verifyAlipayRsa2Callback({ ...notifyParams, total_amount: '0.01' }, publicPem);
    expect(tampered.valid).toBe(false);

    // 非成功交易状态与空状态必须严格拦截
    const closedCheck = await verifyAlipayRsa2Callback(
      { ...notifyParams, trade_status: 'TRADE_CLOSED' },
      publicPem
    );
    expect(closedCheck.valid).toBe(false);

    const { trade_status: _missingStatus, ...missingStatusParams } = notifyParams;
    missingStatusParams.sign = await signAlipayRsa2(missingStatusParams, privatePem);
    const missingCheck = await verifyAlipayRsa2Callback(missingStatusParams, publicPem);
    expect(missingCheck.valid).toBe(false);
    expect(missingCheck.reason).toContain('MISSING_STATUS');
  });

  it('validateFxRateWithinGuard 放行合理波动并严格熔断暴涨暴跌行情', () => {
    expect(validateFxRateWithinGuard(7.24, 7.21).safe).toBe(true);
    expect(validateFxRateWithinGuard(7.5, null).safe).toBe(true);

    // 单次暴跌 > 10% 触发熔断
    const dropGuard = validateFxRateWithinGuard(6.1, 7.25);
    expect(dropGuard.safe).toBe(false);
    expect(dropGuard.reason).toContain('熔断');

    // 超出全局安全边界 [5.5, 9.0] 直接拒绝
    expect(validateFxRateWithinGuard(3.2, null).safe).toBe(false);
    expect(validateFxRateWithinGuard(12.5, 7.2).safe).toBe(false);
  });

  it('fetchLiveRatesFromPublicApis 在部分源不可用时仍能由可用数据源秒级返回最新汇率', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('open.er-api.com')) {
        return new Response(JSON.stringify({ rates: { CNY: 6.6933 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('upstream blocked');
    }) as typeof fetch;

    const result = await fetchLiveRatesFromPublicApis(mockFetch);
    expect(result.usdCny).toBe(6.6933);
    expect(result.usdtCny).toBe(6.6933);
    expect(result.source).toBe('open-er-api');
  });

  it('syncLiveExchangeRates 原子批处理写入全套汇率快照且在波动超限时保持原快照不变', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    try {
      const env = { DB: d1, APP_ENV: 'test' } as Env;
      const first = await syncLiveExchangeRates(env, {
        force: true,
        customRates: { usdCny: 7.12, usdtCny: 7.14, source: 'test-fx-batch' },
      });
      expect(first.ok).toBe(true);
      const snap1 = await loadCachedFxSnapshot(env);
      expect(snap1.usd_cny).toBe(7.12);
      expect(snap1.usdt_cny).toBe(7.14);
      expect(snap1.source).toBe('test-fx-batch');

      // 触发单次波动超 10% 熔断：4 个字段应整体保持原快照不变
      const blocked = await syncLiveExchangeRates(env, {
        force: true,
        customRates: { usdCny: 8.5, usdtCny: 8.5, source: 'bad-spike' },
      });
      expect(blocked.ok).toBe(false);
      const snap2 = await loadCachedFxSnapshot(env);
      expect(snap2.usd_cny).toBe(7.12);
      expect(snap2.source).toBe('test-fx-batch');
    } finally {
      close();
    }
  });

  it('createAlipayFaceToFaceSession 发单报文签名正确、异常错误码抛 upstream 且拦截内网 gateway_url SSRF', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const privatePem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');

    const env = { DB: {} as D1Database, APP_ENV: 'test', SANDBOX_MODE: 'false' } as Env;
    const capturedBodies: URLSearchParams[] = [];

    const fetchStub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body || ''));
      capturedBodies.push(form);
      if (form.get('biz_content')?.includes('FAIL-OUT-TRADE')) {
        return new Response(
          JSON.stringify({
            alipay_trade_precreate_response: {
              code: '40004',
              msg: 'Business Failed',
              sub_msg: '交易参数异常',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          alipay_trade_precreate_response: {
            code: '10000',
            msg: 'Success',
            out_trade_no: 'PAY-ALIPAY-001',
            qr_code: 'https://qr.alipay.com/bax_unit_001',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchStub);

    // 1. 正常发单：验证字典序签名（含 sign_type）可用公钥验证且 biz_content 准确
    const session = await createAlipayFaceToFaceSession(
      env,
      { app_id: '2021000123456789', private_key: privatePem },
      {
        intentNo: 'PAY-ALIPAY-001',
        subject: '测试商品订单',
        amountCny: 68.5,
        originUrl: 'https://shop.example.com/',
      }
    );
    expect(session.currency).toBe('CNY');
    expect(session.payAmount).toBe(68.5);
    expect(session.qrContent).toBe('https://qr.alipay.com/bax_unit_001');
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const firstFetchInit = fetchStub.mock.calls[0]?.[1];
    expect(firstFetchInit?.redirect).toBe('manual');
    expect(firstFetchInit?.signal).toBeDefined();

    const formParams = Object.fromEntries(capturedBodies[0].entries());
    expect(formParams.sign_type).toBe('RSA2');
    expect(JSON.parse(formParams.biz_content).out_trade_no).toBe('PAY-ALIPAY-001');
    const signContent = buildAlipaySignContent(formParams, { omitSignType: false });
    const sigRaw = Uint8Array.from(atob(formParams.sign), (c) => c.charCodeAt(0));
    const pubCryptoKey = await crypto.subtle.importKey(
      'spki',
      spki,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      pubCryptoKey,
      sigRaw,
      new TextEncoder().encode(signContent)
    );
    expect(verified).toBe(true);

    // 2. 上游返回非 10000 状态码抛出 upstream 错误
    await expect(
      createAlipayFaceToFaceSession(
        env,
        { app_id: '2021000123456789', private_key: privatePem },
        {
          intentNo: 'FAIL-OUT-TRADE',
          subject: '失败单',
          amountCny: 10,
          originUrl: 'https://shop.example.com',
        }
      )
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    // 3. 传入内网环回 gateway_url 必须触发 SSRF 拦截且不会发起网络请求
    const callsBeforeSsrf = fetchStub.mock.calls.length;
    await expect(
      createAlipayFaceToFaceSession(
        env,
        {
          app_id: '2021000123456789',
          private_key: privatePem,
          gateway_url: 'http://127.0.0.1:8080/gateway.do',
        },
        {
          intentNo: 'SSRF-TEST-1',
          subject: '内网探测',
          amountCny: 10,
          originUrl: 'https://shop.example.com',
        }
      )
    ).rejects.toThrow(/安全拦截/);
    expect(fetchStub).toHaveBeenCalledTimes(callsBeforeSsrf);

    // 4. 支付宝网关响应 302 重定向时必须显式拦截并抛出 UPSTREAM_ERROR
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/steal' } }))
    );
    await expect(
      createAlipayFaceToFaceSession(
        env,
        { app_id: '2021000123456789', private_key: privatePem },
        {
          intentNo: 'ALIPAY-302-TEST',
          subject: '重定向拦截',
          amountCny: 10,
          originUrl: 'https://shop.example.com',
        }
      )
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    // 5. FX 实时汇率抓取传递 redirect: 'manual' 并拒绝 302 响应
    const fxInitList: Array<RequestInit | undefined> = [];
    const fxRedirectFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fxInitList.push(init);
      return new Response(JSON.stringify({ rates: { CNY: 7.2 } }), {
        status: 302,
        headers: { Location: 'http://127.0.0.1/fx' },
      });
    }) as typeof fetch;
    await expect(fetchLiveRatesFromPublicApis(fxRedirectFetch)).rejects.toThrow(/HTTP 302/);
    expect(fxInitList.length).toBeGreaterThan(0);
    expect(fxInitList.every((init) => init?.redirect === 'manual')).toBe(true);
  });

  it('fetchLiveRatesFromPublicApis 宽限窗优选专用 USDT 源、屏蔽异常 jsdelivr 抢跑并保证并发快照原子不撕裂', async () => {
    // 1. open-er-api 立即返回，coingecko 在 50ms（< 350ms 宽限窗）返回专用汇率 -> 必须优选 coingecko
    const graceMockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('open.er-api.com')) {
        return new Response(JSON.stringify({ rates: { CNY: 7.11 } }), { status: 200 });
      }
      if (url.includes('api.coingecko.com')) {
        await new Promise((r) => setTimeout(r, 50));
        return new Response(JSON.stringify({ tether: { cny: 7.22 }, 'usd-coin': { cny: 7.19 } }), {
          status: 200,
        });
      }
      throw new Error('unavailable');
    }) as typeof fetch;

    const graceRes = await fetchLiveRatesFromPublicApis(graceMockFetch);
    expect(graceRes.source).toBe('coingecko');
    expect(graceRes.usdtCny).toBe(7.22);
    expect(graceRes.usdCny).toBe(7.19);

    // 2. jsdelivr 立即返回异常 usd.usdt=0.01，coingecko 30ms 后返回正常 -> 异常值不得作为专用源抢先结束竞速
    const abnormalJsDelivrFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('jsdelivr.net')) {
        return new Response(JSON.stringify({ usd: { cny: 7.05, usdt: 0.01 } }), { status: 200 });
      }
      if (url.includes('api.coingecko.com')) {
        await new Promise((r) => setTimeout(r, 30));
        return new Response(JSON.stringify({ tether: { cny: 7.24 }, 'usd-coin': { cny: 7.2 } }), {
          status: 200,
        });
      }
      throw new Error('unavailable');
    }) as typeof fetch;

    const cleanRes = await fetchLiveRatesFromPublicApis(abnormalJsDelivrFetch);
    expect(cleanRes.source).toBe('coingecko');
    expect(cleanRes.usdtCny).toBe(7.24);

    // 3. 并发调用 syncLiveExchangeRates 时 4 个配置键值必须同源一致、不出现跨源撕裂
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    try {
      const env = { DB: d1, APP_ENV: 'test' } as Env;
      await Promise.all([
        syncLiveExchangeRates(env, {
          force: true,
          customRates: { usdCny: 7.11, usdtCny: 7.12, source: 'source-alpha' },
        }),
        syncLiveExchangeRates(env, {
          force: true,
          customRates: { usdCny: 7.31, usdtCny: 7.32, source: 'source-beta' },
        }),
      ]);
      const db = createDb(d1);
      const rows = await db.select().from(siteSettings);
      const map = new Map(rows.map((r) => [r.key, r.value]));
      const src = map.get('fx_last_source');
      expect(['source-alpha', 'source-beta']).toContain(src);
      if (src === 'source-alpha') {
        expect(map.get('fx_usd_cny')).toBe('7.1100');
        expect(map.get('fx_usdt_cny')).toBe('7.1200');
      } else {
        expect(map.get('fx_usd_cny')).toBe('7.3100');
        expect(map.get('fx_usdt_cny')).toBe('7.3200');
      }
    } finally {
      close();
    }
  });
});
