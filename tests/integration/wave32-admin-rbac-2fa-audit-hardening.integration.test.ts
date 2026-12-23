import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  passwordResetCodes,
  siteSettings,
  userSessions,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { disableAdminTotpRepo } from '../../worker/domains/auth/auth.security.repo';
import { resolveAdminRouteAuditMeta } from '../../worker/infra/audit';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep, isValidTotpSecretBase32 } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 32：管理端 RBAC 越权封堵、2FA 低熵与关闭会话吊销、改密并发 CAS 与嵌套审计防污染加固', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 拒绝低熵重复字符 TOTP 密钥、关闭 2FA 原子 CAS 防误删锁态并吊销其他管理员旧会话与重置码', async () => {
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeDefined();

    // 1.1 低熵重复字符 Base32 密钥（全 A = 10 字节全 0、2~7 种字符循环）必须全部拒绝
    for (const weakSecret of [
      'AAAAAAAAAAAAAAAA',
      'ABABABABABABABAB',
      'ABCDEFGABCDEFGAB',
      '22222222222222222222222222222222',
    ]) {
      expect(isValidTotpSecretBase32(weakSecret)).toBe(false);
      const badCode = await computeTotpCodeAtStep(weakSecret, Math.floor(Date.now() / 30_000));
      const res = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ secret: weakSecret, code: badCode }),
      });
      expect(res.status).toBe(400);
    }

    // 1.2 未开启 2FA 时调用 disableAdminTotpRepo 触发 CAS 未命中，不会误删安全状态键
    const lockKey = `admin_totp_lock:${adminRow.id}`;
    await ctx.db.insert(siteSettings).values({
      key: lockKey,
      value: JSON.stringify({ fails: 3, lockedUntilMs: 0, lastFailMs: Date.now() }),
    });
    const casMiss = await disableAdminTotpRepo(ctx.db, adminRow.id, null);
    expect(casMiss).toBe(false);
    const [lockAfterMiss] = await ctx.db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, lockKey))
      .limit(1);
    expect(lockAfterMiss).toBeDefined();

    // 1.3 正常启用 2FA：同时清理未使用重置码
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: adminRow.id,
      email: adminRow.email,
      codeHash: await sha256Hex('pre-2fa-enable-reset'),
      expiresAt: '2099-12-31 23:59:59',
    });
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminAuth,
    });
    expect(setupRes.status).toBe(200);
    const secret = setupRes.data.secret;
    expect(isValidTotpSecretBase32(secret)).toBe(true);

    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(secret, stepNow - 1);
    const enableRes = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(
      await ctx.db.select().from(passwordResetCodes).where(eq(passwordResetCodes.userId, adminRow.id))
    ).toHaveLength(0);

    // 1.4 管理员开启 2FA 后再签发第二台设备会话，随后在主会话关闭 2FA：
    //     第二台设备会话与在途重置码必须同步吊销，仅保留发起关闭操作的当前会话
    const loginCode = await computeTotpCodeAtStep(secret, stepNow);
    const secondLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: loginCode,
      }),
    });
    expect(secondLogin.status).toBe(200);
    const otherAdminHeaders = { Authorization: `Bearer ${secondLogin.data.token}` };

    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: adminRow.id,
      email: adminRow.email,
      codeHash: await sha256Hex('pre-2fa-disable-reset'),
      expiresAt: '2099-12-31 23:59:59',
    });

    const disableCode = await computeTotpCodeAtStep(secret, stepNow + 1);
    const disableRes = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/disable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ code: disableCode }),
    });
    expect(disableRes.status).toBe(200);
    expect(disableRes.data.enabled).toBe(false);

    // 当前会话保持有效，其他管理员会话立即 403，未使用重置码清空
    const currentCheck = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/status', {
      headers: adminAuth,
    });
    expect(currentCheck.status).toBe(200);
    expect(currentCheck.data.enabled).toBe(false);

    const otherCheck = await ctx.jsonRequest('/api/admin/2fa/status', {
      headers: otherAdminHeaders,
    });
    expect(otherCheck.status).toBe(403);

    expect(
      await ctx.db.select().from(passwordResetCodes).where(eq(passwordResetCodes.userId, adminRow.id))
    ).toHaveLength(0);
  });

  it('2. /api/auth/change-password 并发 CAS 仅允许单次生效 + 拉黑/冻结账号禁止发起与核销密码重置', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w32-race-member@example.test', password: 'InitialPassword123!' }),
      }
    );
    expect(reg.status).toBe(200);
    const memberHeaders = { Authorization: `Bearer ${reg.data.token}` };
    const memberId = reg.data.user.id;

    // 2.1 并发两次自主改密：CAS 保证严格仅 1 次成功，另 1 次返回 409/400，且仅存 1 条有效新会话
    const [chgA, chgB] = await Promise.all([
      ctx.jsonRequest<{ ok?: boolean; token?: string }>('/api/auth/change-password', {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          current_password: 'InitialPassword123!',
          new_password: 'NewPasswordAlpha123!',
        }),
      }),
      ctx.jsonRequest<{ ok?: boolean; token?: string }>('/api/auth/change-password', {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          current_password: 'InitialPassword123!',
          new_password: 'NewPasswordBeta123!',
        }),
      }),
    ]);
    const statuses = [chgA.status, chgB.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    const activeSessions = await ctx.db.select().from(userSessions).where(eq(userSessions.userId, memberId));
    expect(activeSessions).toHaveLength(1);

    // 2.2 会员申请重置码后被拉黑：核销 /api/auth/reset-password 必须 403 拒绝，且再次申请不落库新重置码
    const rawCode = '847291';
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: memberId,
      email: 'w32-race-member@example.test',
      codeHash: await sha256Hex(`pwd-reset:0:w32-race-member@example.test:${rawCode}`),
      expiresAt: '2099-12-31 23:59:59',
    });

    const banRes = await ctx.jsonRequest(`/api/admin/members/${memberId}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'blacklisted', reason: 'Wave32 封禁防改密验证' }),
    });
    expect(banRes.status).toBe(200);

    const confirmWhileBanned = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: 'w32-race-member@example.test',
        code: rawCode,
        new_password: 'BypassedBannedPassword123!',
      }),
    });
    expect(confirmWhileBanned.status).toBe(403);

    // 冻结非拉黑状态账号同样在 forgot-password 时静默返回 200 且不插入新验证码
    await ctx.db.delete(passwordResetCodes).where(eq(passwordResetCodes.userId, memberId));
    await ctx.db.update(users).set({ status: 'frozen' }).where(eq(users.id, memberId));

    const forgotWhileFrozen = await ctx.jsonRequest('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'w32-race-member@example.test' }),
    });
    expect(forgotWhileFrozen.status).toBe(200);
    expect(
      await ctx.db.select().from(passwordResetCodes).where(eq(passwordResetCodes.userId, memberId))
    ).toHaveLength(0);
  });

  it('3. 管理端会员调账 RBAC 禁止对管理员自身或同级管理员调账 + 嵌套路由审计元数据零污染 + CSV 导出禁缓存', async () => {
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeDefined();

    // 3.1 禁止对管理员账号调用 /api/admin/members/:adminId/adjust-balance 刷余额
    const selfAdjust = await ctx.jsonRequest(`/api/admin/members/${adminRow.id}/adjust-balance`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ amount: 9999, reason: 'Wave32 越权自调账测试' }),
    });
    expect(selfAdjust.status).toBe(403);

    const adminTxRows = await ctx.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, adminRow.id));
    expect(adminTxRows).toHaveLength(0);

    // 3.2 嵌套子资源路由 resolveAdminRouteAuditMeta：零伪 targetId、零动态 ID 混入 action
    expect(resolveAdminRouteAuditMeta('POST', '/api/admin/upstreams/bindings')).toEqual({
      action: 'upstreams.bindings.create_or_exec',
      targetType: 'upstreams.bindings',
      targetId: '',
    });
    expect(resolveAdminRouteAuditMeta('PUT', '/api/admin/upstreams/bindings/12')).toEqual({
      action: 'upstreams.bindings.update',
      targetType: 'upstreams.bindings',
      targetId: '12',
    });
    expect(resolveAdminRouteAuditMeta('POST', '/api/admin/upstreams/bindings/12/pull-cards')).toEqual({
      action: 'upstreams.bindings.create_or_exec.pull-cards',
      targetType: 'upstreams.bindings',
      targetId: '12',
    });
    expect(resolveAdminRouteAuditMeta('PUT', '/api/admin/upstreams/items/42')).toEqual({
      action: 'upstreams.items.update',
      targetType: 'upstreams.items',
      targetId: '42',
    });
    expect(resolveAdminRouteAuditMeta('POST', '/api/admin/upstreams/local-orders/AH-W32-1/retry')).toEqual({
      action: 'upstreams.local-orders.create_or_exec.retry',
      targetType: 'upstreams.local-orders',
      targetId: 'AH-W32-1',
    });
    expect(
      resolveAdminRouteAuditMeta('POST', '/api/admin/upstreams/local-orders/AH-W32-1/manual-fulfill')
    ).toEqual({
      action: 'upstreams.create_or_exec.manual-fulfill',
      targetType: 'upstreams',
      targetId: 'AH-W32-1',
    });

    // 3.3 审计日志 CSV 与财务对账 CSV 导出均强制携带 Cache-Control: private, no-store
    const auditCsvRes = await ctx.request('/api/admin/audit-logs/csv', { headers: adminAuth });
    expect(auditCsvRes.status).toBe(200);
    expect(auditCsvRes.headers.get('Cache-Control')).toBe('private, no-store');

    const financeCsvRes = await ctx.request('/api/admin/finance/reconciliation/csv', { headers: adminAuth });
    expect(financeCsvRes.status).toBe(200);
    expect(financeCsvRes.headers.get('Cache-Control')).toBe('private, no-store');
  });
});
