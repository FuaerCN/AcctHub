import { evaluateFlashSale } from '@shared/domain/commerce-modes';
import { escapeCsvCell, formatCsvRow } from '@shared/domain/csv';
import { resolveEffectiveUnitPrice } from '@shared/domain/pricing';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveOrderPromoDeductionPreview } from '../../worker/domains/orders/orders.pricing';
import type { AppBindings, Env } from '../../worker/env';
import {
  hashPassword as hashAuthPassword,
  verifyPassword as verifyAuthPassword,
} from '../../worker/infra/auth-crypto';
import {
  generateBizNo,
  generateRandomCode,
  hashPassword as hashQueryPassword,
  randomUniformInt,
  timingSafeEqual,
  toBase64Utf8,
  verifyPassword as verifyQueryPassword,
} from '../../worker/infra/crypto';
import { assertSafeOutboundUrl } from '../../worker/infra/http';
import { sendEmailViaProvider } from '../../worker/infra/mail.providers';
import { getClientIp, normalizeClientIpLiteral } from '../../worker/infra/security';
import { escapeSqlLikePattern } from '../../worker/infra/sql-like';
import { createCorsMiddleware } from '../../worker/middleware/cors.middleware';
import { createPublicDemoGuardMiddleware } from '../../worker/middleware/demo-guard.middleware';
import { createSecurityHeadersMiddleware } from '../../worker/middleware/security-headers.middleware';

describe('Axiomatic 安全与金融不变量对抗回归测试', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. 密码学原语：常量时间比较隐藏长度、畸形哈希零崩溃、拒绝采样均匀随机无模偏差', async () => {
    expect(timingSafeEqual('secret-alpha-123', 'secret-alpha-123')).toBe(true);
    expect(timingSafeEqual('secret-alpha-123', 'secret-alpha-124')).toBe(false);
    expect(timingSafeEqual('short', 'much-longer-secret-value-without-early-return')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('🔥Unicode口令', '🔥Unicode口令')).toBe(true);
    expect(timingSafeEqual('🔥Unicode口令', '🔥Unicode口令2')).toBe(false);

    // 畸形 Base64URL / Hex 哈希输入不会抛 500 InvalidCharacterError
    const malformedHashes = [
      '',
      '.',
      'a.b',
      '%%%invalid_base64%%%.@@@invalid@@@',
      'a.===',
      'pbkdf2$$',
      'pbkdf2$zz$1234',
      'pbkdf2$123$abcdef',
    ];
    for (const bad of malformedHashes) {
      await expect(verifyAuthPassword('Password123!', bad)).resolves.toBe(false);
      await expect(verifyQueryPassword('Password123!', bad)).resolves.toBe(false);
    }

    const authHash = await hashAuthPassword('CorrectHorseBatteryStaple!');
    const queryHash = await hashQueryPassword('GuestQuery999!');
    expect(await verifyAuthPassword('CorrectHorseBatteryStaple!', authHash)).toBe(true);
    expect(await verifyQueryPassword('CorrectHorseBatteryStaple!', authHash)).toBe(true);
    expect(await verifyQueryPassword('GuestQuery999!', queryHash)).toBe(true);
    expect(await verifyAuthPassword('GuestQuery999!', queryHash)).toBe(true);

    // 属性测试：200 次随机业务单号与分组随机码满足严格格式边界
    for (let i = 0; i < 200; i++) {
      const v = randomUniformInt(37);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(37);
      expect(generateBizNo('AH', 6)).toMatch(/^AH\d{14}$/);
      expect(generateRandomCode('CDK-', 16, { groupSize: 4 })).toMatch(
        /^CDK-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/
      );
    }
  });

  it('2. 出站 SSRF 纵深拦截：单标签容器主机、DNS 重绑定、组播/Fake-IP 及 allowLocalhost 私网隔离', () => {
    const alwaysBlocked = [
      'http://redis:6379/',
      'http://postgres:5432/api',
      'http://kubernetes/api',
      'http://metadata/',
      'http://127.0.0.1.nip.io/hook',
      'http://169.254.169.254.sslip.io/latest/meta-data/',
      'http://10.0.0.1.xip.io/',
      'http://localtest.me:8080/',
      'http://sub.lvh.me/',
      'http://router.home.arpa/',
      'http://api.default.svc.cluster.local/',
      'http://payment.default.svc/',
      'http://100.100.100.200/latest/meta-data/',
      'http://198.18.0.1/clash-fake-ip',
      'http://198.19.255.254/bench',
      'http://192.0.0.1/ietf',
      'http://224.0.0.1/multicast',
      'http://255.255.255.255/broadcast',
      'http://2130706433/',
      'http://0x7f.0.0.1/',
    ];
    for (const url of alwaysBlocked) {
      expect(() => assertSafeOutboundUrl(url, false), url).toThrow();
    }

    // allowLocalhost=true 仅放行环回地址，仍严格封锁 RFC1918 私网、CGNAT/阿里云元数据与组播段
    expect(assertSafeOutboundUrl('http://localhost:8787/hook', true).hostname).toBe('localhost');
    expect(assertSafeOutboundUrl('http://127.0.0.1:8787/hook', true).hostname).toBe('127.0.0.1');
    expect(assertSafeOutboundUrl('http://[::1]:8787/hook', true).hostname).toBe('[::1]');
    for (const lanUrl of [
      'http://10.0.0.8:8080/admin',
      'http://172.16.5.4/internal',
      'http://192.168.1.1/router',
      'http://100.100.100.200/latest/meta-data/',
      'http://169.254.169.254/latest/meta-data/',
      'http://redis:6379/',
    ]) {
      expect(
        () => assertSafeOutboundUrl(lanUrl, true),
        `allowLocalhost should still block ${lanUrl}`
      ).toThrow();
    }
  });

  it('3. 客户端 IP 反伪造：生产/预发拒信 X-Forwarded-For，且折叠 ::ffff: IPv4 映射绕过', () => {
    const spoofReq = new Request('https://shop.example.com/api/orders', {
      headers: { 'X-Forwarded-For': '198.51.100.88, 10.0.0.1' },
    });
    expect(getClientIp(spoofReq, { APP_ENV: 'production' })).toBe('127.0.0.1');
    expect(getClientIp(spoofReq, { APP_ENV: 'staging' })).toBe('127.0.0.1');
    expect(getClientIp(spoofReq, { APP_ENV: 'test' })).toBe('198.51.100.88');

    const cfMappedReq = new Request('https://shop.example.com/api/orders', {
      headers: {
        'CF-Connecting-IP': '::ffff:203.0.113.55',
        'X-Forwarded-For': '1.2.3.4',
      },
    });
    expect(getClientIp(cfMappedReq, { APP_ENV: 'production' })).toBe('203.0.113.55');
    expect(normalizeClientIpLiteral('[::ffff:c000:0280]')).toBe('192.0.2.128');
    expect(normalizeClientIpLiteral('not-an-ip-address-at-all')).toBeNull();
    expect(normalizeClientIpLiteral('999.999.999.999')).toBeNull();
  });

  it('4. CSV 公式/DDE 注入全前缀中和与 SQL LIKE 通配符转义', () => {
    for (const payload of [
      '=1+1',
      '+cmd|"/C calc"!A0',
      '-2+3',
      '@SUM(1+1)',
      '|calc.exe',
      ' =1+1',
      '\n=1+1',
      '\r=1+1',
      '\t@IMPORTXML()',
      '＝1+1',
    ]) {
      const escaped = escapeCsvCell(payload);
      expect(escaped.startsWith(`"'`), payload).toBe(true);
    }
    expect(formatCsvRow(['ID', '普通"文本"', ' =DDE'])).toBe(`"ID","普通""文本""","' =DDE"`);
    expect(escapeSqlLikePattern('100%_admin\\test')).toBe('100\\%\\_admin\\\\test');
  });

  it('5. HTTP 安全响应头、CORS 无 Origin 零通配符泄露与公开演示护盾全路径覆盖', async () => {
    const app = new Hono<AppBindings>();
    app.use('*', createSecurityHeadersMiddleware());
    app.use('/api/*', createCorsMiddleware());
    app.use('/api/*', createPublicDemoGuardMiddleware());
    app.all('*', (c) =>
      c.req.path.startsWith('/api/')
        ? c.json({ ok: true })
        : c.html('<!doctype html><html><body>ok</body></html>')
    );

    const prodEnv = {
      APP_ENV: 'production',
      ALLOWED_ORIGINS: 'https://console.example.com',
    } as Env;

    // 无 Origin 请求不得返回 Access-Control-Allow-Origin: *
    const apiNoOrigin = await app.request('https://console.example.com/api/health', undefined, prodEnv);
    expect(apiNoOrigin.headers.has('Access-Control-Allow-Origin')).toBe(false);
    expect(apiNoOrigin.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(apiNoOrigin.headers.get('X-Frame-Options')).toBe('DENY');
    expect(apiNoOrigin.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(apiNoOrigin.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(apiNoOrigin.headers.get('Content-Security-Policy')).toContain("default-src 'none'");

    // 预检请求必须放行 X-API-Key / Idempotency-Key / X-Product-Access-Code / Turnstile 头
    const preflight = await app.request(
      'https://console.example.com/api/orders',
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://console.example.com',
          'Access-Control-Request-Method': 'POST',
        },
      },
      prodEnv
    );
    const allowHeaders = (preflight.headers.get('Access-Control-Allow-Headers') || '').toLowerCase();
    for (const h of [
      'x-api-key',
      'idempotency-key',
      'x-product-access-code',
      'x-turnstile-token',
      'cf-turnstile-response',
    ]) {
      expect(allowHeaders).toContain(h);
    }

    const htmlRes = await app.request('https://console.example.com/', undefined, prodEnv);
    expect(htmlRes.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");

    // 公开演示模式拦截新增的全部高危 SSRF / 外发 / 域名 / 支付通道篡改路由
    const demoEnv = {
      APP_ENV: 'development',
      SANDBOX_MODE: 'true',
      PUBLIC_DEMO_MODE: 'true',
    } as Env;
    for (const [method, path] of [
      ['POST', '/api/agent/domains'],
      ['PUT', '/api/agent/domains/12/primary'],
      ['DELETE', '/api/agent/domains/12'],
      ['POST', '/api/admin/mail-test'],
      ['POST', '/api/admin/notify-test'],
      ['PUT', '/api/admin/ai/config'],
      ['POST', '/api/admin/ai/test'],
      ['PUT', '/api/admin/payment-plugins/epay'],
      ['PUT', '/api/agent/mail-config'],
      ['POST', '/api/agent/mail-test'],
      ['PUT', '/api/agent/oauth/config'],
      ['PUT', '/api/agent/payment-plugins/epay'],
    ] as const) {
      const res = await app.request(`http://127.0.0.1${path}`, { method }, demoEnv);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('6. 邮件服务商 RFC 5322 发件人头注入清洗与非 ASCII API Key 安全 Base64 编码', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}', { status: 200 }));
    expect(() => toBase64Utf8('api:密钥含中文🔥')).not.toThrow();

    await sendEmailViaProvider(
      {
        owner_agent_id: 0,
        provider: 'mailgun',
        enabled: true,
        auto_send_order: true,
        auto_send_restock: true,
        api_key: '密钥含中文🔥\r\nInjected: 1',
        from_email: 'noreply@example.com\r\nBcc: victim@example.com',
        from_name: 'Admin "Shop" <attacker@evil.com>\r\nBcc: spy@evil.com',
        reply_to: 'support@example.com\r\nX-Inject: 1',
        mailgun_domain: 'mg.example.com',
        api_endpoint: '',
        footer_note: '',
        order_email_subject_tpl: '',
        order_email_body_tpl: '',
        updated_at: '2026-12-12T00:00:00Z',
      },
      {
        to: 'buyer@example.com\r\nCc: leak@evil.com',
        subject: 'Order Delivered\r\nBcc: leak@evil.com',
        html: '<p>Card</p>',
        text: 'Card',
        scene: 'order_delivery',
      }
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] ?? [];
    const bodyParams = new URLSearchParams(String(init?.body || ''));
    const fromVal = bodyParams.get('from') || '';
    expect(fromVal).not.toMatch(/[\r\n]/);
    expect(fromVal.startsWith('"Admin \\"Shop\\" <attacker@evil.com> Bcc: spy@evil.com" <')).toBe(true);
  });

  it('7. 同源计价与推广金抵扣不变量：禁止直收/代理批发套现推广金、代理阶梯仅推荐更优档位、UTC 时间无偏移', () => {
    const fakeAgentUser = {
      id: 7,
      site_agent_id: 0,
      email: 'agent@example.test',
      display_name: 'Agent',
      role: 'agent' as const,
      balance: 200,
      total_recharged: 500,
      referral_code: null,
      promo_balance: 80,
    };

    // 1) 分站直收订单严禁抵扣平台推广金
    const directCollect = resolveOrderPromoDeductionPreview({
      user: { ...fakeAgentUser, role: 'user' },
      usePromoBalance: true,
      payableAmount: 100,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      tenantAgentId: 2,
      buyerAgentForWholesale: null,
      sellerCostFloor: 70,
    });
    expect(directCollect.maxDeductibleAmount).toBe(0);
    expect(directCollect.promoUsedAmount).toBe(0);
    expect(directCollect.netTotalAmount).toBe(100);

    // 2) 代理批发拿货订单严禁使用零售推广金击穿底价套现
    const wholesale = resolveOrderPromoDeductionPreview({
      user: fakeAgentUser,
      usePromoBalance: true,
      payableAmount: 85,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      tenantAgentId: 1,
      buyerAgentForWholesale: { id: 7, parentAgentId: 1 },
      sellerCostFloor: 75,
    });
    expect(wholesale.maxDeductibleAmount).toBe(0);
    expect(wholesale.promoUsedAmount).toBe(0);
    expect(wholesale.netTotalAmount).toBe(85);

    // 3) 代理 8.5 折（85 元）下单 1 件，当 3 件 9 折（90 元）不优于 85 元、10 件 8 折（80 元）更优时，nextBulkTier 直接指向 10 件档
    const priceDecision = resolveEffectiveUnitPrice({
      retailUnitPrice: 100,
      quantity: 1,
      tiers: [
        { min_qty: 3, discount_rate: 0.9 },
        { min_qty: 10, discount_rate: 0.8 },
      ],
      agentDiscountRate: 0.85,
    });
    expect(priceDecision.appliedMode).toBe('agent_tier');
    expect(priceDecision.unitPrice).toBe(85);
    expect(priceDecision.nextBulkTier?.min_qty).toBe(10);
    expect(priceDecision.nextBulkTier?.projected_unit_price).toBe(80);

    // 4) SQLite UTC 时间格式秒杀窗口按 UTC 精确比较
    const flash = evaluateFlashSale(
      {
        flashSalePrice: 19.9,
        flashSaleStartAt: '2026-12-12 00:00:00',
        flashSaleEndAt: '2026-12-12 02:00:00',
        flashSaleLimit: 10,
        flashSaleSold: 3,
      },
      Date.parse('2026-12-12T01:30:00Z')
    );
    expect(flash.status).toBe('active');
    const endedFlash = evaluateFlashSale(
      {
        flashSalePrice: 19.9,
        flashSaleStartAt: '2026-12-12 00:00:00',
        flashSaleEndAt: '2026-12-12 02:00:00',
      },
      Date.parse('2026-12-12T02:00:01Z')
    );
    expect(endedFlash.status).toBe('ended');
  });
});
