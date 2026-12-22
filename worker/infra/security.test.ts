import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { createRateLimitMiddleware, resetRateLimitBucketsForTest } from './security';

function createRateLimitApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use('/api/*', createRateLimitMiddleware());
  app.all('/api/*', (c) => c.json({ ok: true }));
  return app;
}

describe('分层滑动窗口限流中间件', () => {
  beforeEach(() => {
    resetRateLimitBucketsForTest();
  });

  it('管理端与工作台读接口独立分桶并按凭据指纹隔离，不挤占默认或登录限流桶', async () => {
    const app = createRateLimitApp();
    const env = {} as Env;

    const adminRes = await app.request(
      'http://127.0.0.1/api/admin/overview',
      { headers: { Authorization: 'Bearer admin-token-alpha-0001' } },
      env
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get('X-RateLimit-Policy')).toBe('admin_api;w=60');
    expect(adminRes.headers.get('X-RateLimit-Limit')).toBe('300');

    const meRes = await app.request(
      'http://127.0.0.1/api/auth/me',
      { headers: { Authorization: 'Bearer member-token-beta-0002' } },
      env
    );
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('X-RateLimit-Policy')).toBe('portal_read;w=60');
    expect(meRes.headers.get('X-RateLimit-Limit')).toBe('240');

    const defaultRes = await app.request('http://127.0.0.1/api/account/profile', { method: 'POST' }, env);
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.headers.get('X-RateLimit-Policy')).toBe('api_default;w=60');
    expect(defaultRes.headers.get('X-RateLimit-Limit')).toBe('120');
  });

  it('高危登录接口保持严格限流且代理 Open API 按 X-API-Key 独立隔离', async () => {
    const app = createRateLimitApp();
    const env = {} as Env;

    for (let i = 0; i < 12; i++) {
      const res = await app.request('http://127.0.0.1/api/auth/login', { method: 'POST' }, env);
      expect(res.status).toBe(200);
    }
    const blocked = await app.request('http://127.0.0.1/api/auth/login', { method: 'POST' }, env);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('X-RateLimit-Policy')).toBe('auth_login;w=60');
    expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });

    const registerRes = await app.request('http://127.0.0.1/api/auth/register', { method: 'POST' }, env);
    expect(registerRes.status).toBe(200);
    expect(registerRes.headers.get('X-RateLimit-Policy')).toBe('auth_register;w=60');

    for (let i = 0; i < 60; i++) {
      const ok = await app.request(
        'http://127.0.0.1/api/v1/reseller/balance',
        { headers: { 'X-API-Key': 'reseller-key-alpha-1111' } },
        env
      );
      expect(ok.status).toBe(200);
    }
    const keyABlocked = await app.request(
      'http://127.0.0.1/api/v1/reseller/balance',
      { headers: { 'X-API-Key': 'reseller-key-alpha-1111' } },
      env
    );
    expect(keyABlocked.status).toBe(429);

    const keyBAllowed = await app.request(
      'http://127.0.0.1/api/v1/reseller/balance',
      { headers: { 'X-API-Key': 'reseller-key-beta-2222' } },
      env
    );
    expect(keyBAllowed.status).toBe(200);
  });

  it('伪造不同 Bearer 或 X-API-Key 无法绕过同 IP 总量兜底上限', async () => {
    const app = createRateLimitApp();
    const env = {} as Env;
    const headersFor = (idx: number) => ({
      'X-Forwarded-For': '198.51.100.77',
      'X-API-Key': `forged-reseller-key-${idx}`,
    });

    // ipFallbackLimit 为 240，同一 IP 下更换 240 个不同伪造 key 应全部放行，第 241 次被拦截
    for (let i = 0; i < 240; i++) {
      const res = await app.request(
        'http://127.0.0.1/api/v1/reseller/balance',
        { headers: headersFor(i) },
        env
      );
      expect(res.status).toBe(200);
    }

    const blocked = await app.request(
      'http://127.0.0.1/api/v1/reseller/balance',
      { headers: headersFor(999) },
      env
    );
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('高危初始化、忘记密码、重置密码与 SSO 换票据接口均启用 10/60s 严格限流', async () => {
    const app = createRateLimitApp();
    const env = {} as Env;

    const endpoints: Array<{ path: string; policy: string }> = [
      { path: '/api/setup/initialize', policy: 'setup_init;w=60' },
      { path: '/api/auth/forgot-password', policy: 'auth_forgot_password;w=60' },
      { path: '/api/auth/reset-password', policy: 'auth_reset_password;w=60' },
      { path: '/api/auth/sso/exchange', policy: 'auth_sso_exchange;w=60' },
    ];

    for (const [idx, ep] of endpoints.entries()) {
      const ip = `203.0.113.${10 + idx}`;
      for (let i = 0; i < 10; i++) {
        const ok = await app.request(
          `http://127.0.0.1${ep.path}`,
          { method: 'POST', headers: { 'X-Forwarded-For': ip } },
          env
        );
        expect(ok.status).toBe(200);
      }
      const blocked = await app.request(
        `http://127.0.0.1${ep.path}`,
        { method: 'POST', headers: { 'X-Forwarded-For': ip } },
        env
      );
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('X-RateLimit-Policy')).toBe(ep.policy);
    }
  });
});
