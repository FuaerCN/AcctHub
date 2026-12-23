import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 113：管理端 RBAC、2FA 独立限流与邮件/告警审计快照补齐', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('[W113-1] POST /api/admin/2fa/* 启用 10 req/min 独立防爆破限流，第 11 次触发 429 而非落入 300 req/min 宽限桶', async () => {
    const adminHeaders = await ctx.adminHeaders();

    for (let i = 0; i < 10; i++) {
      const res = await ctx.jsonRequest<{ secret?: string }>('/api/admin/2fa/setup', {
        method: 'POST',
        headers: adminHeaders,
      });
      expect(res.status).toBe(200);
      expect(res.data.secret).toBeTruthy();
    }

    const blocked = await ctx.jsonRequest<{ code?: string; error?: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(blocked.status).toBe(429);
    expect(blocked.data.error).toBeTruthy();
  });

  it('[W113-2] PUT /api/admin/mail-config 局部更新（不重复传 provider/enabled）时审计日志准确从 result.config 提取 provider、enabled 且零泄露明文密钥', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const initialKey = 're_w113_initial_secret_key_12345';
    const rotatedKey = 're_w113_rotated_secret_key_67890';

    const initRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/mail-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        provider: 'resend',
        from_name: 'AcctHub W113',
        from_email: 'noreply@example.test',
        api_key: initialKey,
      }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.data.ok).toBe(true);

    // 局部更新：仅轮换 api_key，不传 provider 与 enabled
    const partialRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/mail-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        api_key: rotatedKey,
      }),
    });
    expect(partialRes.status).toBe(200);
    expect(partialRes.data.ok).toBe(true);

    const auditRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=mail-config.update&limit=5', {
      method: 'GET',
      headers: adminHeaders,
    });
    expect(auditRes.status).toBe(200);
    expect(auditRes.data.logs.length).toBeGreaterThanOrEqual(2);

    const latest = auditRes.data.logs[0];
    expect(latest.afterJson).not.toContain(rotatedKey);
    expect(latest.afterJson).not.toContain(initialKey);
    expect(JSON.parse(latest.afterJson)).toEqual({
      provider: 'resend',
      enabled: true,
      credentials_updated: true,
    });
  });

  it('[W113-3] PUT /api/admin/notify-config 调整 low_stock_threshold 时准确写入并在审计查询中透出', async () => {
    const adminHeaders = await ctx.adminHeaders();

    const updateRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/notify-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        low_stock_threshold: 17,
        events: ['new_order', 'low_stock'],
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(updateRes.data.ok).toBe(true);

    const auditRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=notify.config_update&limit=5', {
      method: 'GET',
      headers: adminHeaders,
    });
    expect(auditRes.status).toBe(200);
    expect(auditRes.data.logs.length).toBeGreaterThanOrEqual(1);

    const latest = auditRes.data.logs[0];
    expect(JSON.parse(latest.afterJson)).toMatchObject({
      tg_token_changed: false,
      low_stock_threshold: 17,
      events: ['new_order', 'low_stock'],
    });
  });
});
