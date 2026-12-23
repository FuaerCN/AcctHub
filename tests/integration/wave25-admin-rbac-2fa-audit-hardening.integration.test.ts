import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountSecurityTab } from '../../src/features/account/AccountSecurityTab';
import { I18nProvider } from '../../src/i18n';
import { queryKeys } from '../../src/queries/query-keys';
import {
  adminAuditLogs,
  passwordResetCodes,
  siteSettings,
  supportTickets,
  tenantSsoTickets,
  userSessions,
  users,
} from '../../worker/db/schema/index';
import {
  claimTotpStepIfFreshRepo,
  recordAdminTotpFailureRepo,
} from '../../worker/domains/auth/auth.security.repo';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 25：管理端 RBAC、管理员 2FA 并发防暴破、全栈三通道改密 2FA 门禁与审计去重安全快照加固', () => {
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

  it('1. 12 并发多 IP 错码风暴原子触发 5 次锁定、过期与跨窗口亚阈值陈旧失败自动衰减、单语句步长抢占零重放', async () => {
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeDefined();

    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminAuth,
    });
    expect(setupRes.status).toBe(200);
    const secret = setupRes.data.secret;
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(secret, stepNow - 1);

    const enableRes = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    // 并发 12 次不同 IP 错误 TOTP 登录尝试：原子 SQL 计数器限制为 4 次 401 + 8 次 429，且不延长原锁定截止时间
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        ctx.jsonRequest('/api/auth/login', {
          method: 'POST',
          headers: { 'CF-Connecting-IP': `198.51.102.${idx + 10}` },
          body: JSON.stringify({
            email: 'test-operator@example.test',
            password: 'FixtureAdminPassword123!',
            totp_code: '000000',
          }),
        })
      )
    );
    expect(burst.filter((r) => r.status === 401)).toHaveLength(4);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(8);

    // 锁定窗口内即使换新 IP 提交正确新鲜 TOTP 也保持 429 拒绝
    const validNow = await computeTotpCodeAtStep(secret, stepNow);
    const blockedValid = await ctx.jsonRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.88' },
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: validNow,
      }),
    });
    expect(blockedValid.status).toBe(429);

    // 锁定窗口过期后，下一次失败自动将失败计数复位为 1
    const nowMs = Date.now();
    await ctx.db
      .update(siteSettings)
      .set({
        value: JSON.stringify({ fails: 5, lockedUntilMs: nowMs - 10_000, lastFailMs: nowMs - 310_000 }),
      })
      .where(eq(siteSettings.key, `admin_totp_lock:${adminRow.id}`));
    const afterExpiry = await recordAdminTotpFailureRepo(ctx.db, adminRow.id, nowMs);
    expect(afterExpiry.fails).toBe(1);
    expect(afterExpiry.lockedSec).toBe(0);

    // 亚阈值陈旧失败（例如 10 分钟前累计 4 次错码但未触发锁定）自动衰减复位为 1，不会因隔天单次手误直接锁号
    await ctx.db
      .update(siteSettings)
      .set({ value: JSON.stringify({ fails: 4, lockedUntilMs: 0, lastFailMs: nowMs - 10 * 60_000 }) })
      .where(eq(siteSettings.key, `admin_totp_lock:${adminRow.id}`));
    const afterStaleSubThreshold = await recordAdminTotpFailureRepo(ctx.db, adminRow.id, nowMs);
    expect(afterStaleSubThreshold.fails).toBe(1);
    expect(afterStaleSubThreshold.lockedSec).toBe(0);

    // 单语句原子步长抢占 claimTotpStepIfFreshRepo：8 并发同一步长仅 1 个成功，回退旧步长均为拒绝
    const targetStep = stepNow + 50;
    const stepClaims = await Promise.all(
      Array.from({ length: 8 }, () => claimTotpStepIfFreshRepo(ctx.db, adminRow.id, targetStep))
    );
    expect(stepClaims.filter(Boolean)).toHaveLength(1);
    expect(await claimTotpStepIfFreshRepo(ctx.db, adminRow.id, targetStep - 1)).toBe(false);
    expect(await claimTotpStepIfFreshRepo(ctx.db, adminRow.id, targetStep + 1)).toBe(true);
  });

  it('2. 全栈三通道管理员改密/找回 2FA 门禁、AccountSecurityTab 动态 TOTP 渲染、SSO 跨站票据 RBAC 拦截与审计溯源', async () => {
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeDefined();

    // RBAC 边界：总控管理员在主站调用 /api/auth/sso/issue 签发分站跨站免登票据须立即 403 拒绝
    const ssoIssueRes = await ctx.jsonRequest<{ code?: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(ssoIssueRes.status).toBe(403);

    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminAuth,
    });
    const secret = setupRes.data.secret;
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(secret, stepNow - 1);

    const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    // 模拟 2FA 开启后已进入下一周期，后续三通道改密分别使用严格更新的 stepNow-1 / stepNow / stepNow+1
    await ctx.db
      .update(siteSettings)
      .set({ value: String(stepNow - 2) })
      .where(eq(siteSettings.key, `admin_totp_enable_step:${adminRow.id}`));

    // GET /api/account/security 实时返回 totp_enabled: true，且前端 AccountSecurityTab 渲染 6 位 2FA 输入框
    const secInfo = await ctx.jsonRequest<{ role: string; totp_enabled: boolean }>('/api/account/security', {
      headers: adminAuth,
    });
    expect(secInfo.status).toBe(200);
    expect(secInfo.data.totp_enabled).toBe(true);

    const qc = new QueryClient();
    qc.setQueryData(queryKeys.accountSecurity(), secInfo.data);
    const secHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            I18nProvider,
            null,
            React.createElement(AccountSecurityTab, {
              user: {
                id: adminRow.id,
                email: adminRow.email,
                display_name: adminRow.displayName,
                role: 'admin',
                balance: 0,
                promo_balance: 0,
                total_recharged: 0,
              },
              onRefreshUser: () => undefined,
              onToast: () => undefined,
              onError: () => undefined,
            })
          )
        )
      )
    );
    expect(secHtml).toContain('id="sec-totp-code"');
    expect(secHtml).toContain('autoComplete="one-time-code"');

    // 未提供 totp_code 时，两个自主改密接口均须返回 401 TOTP_REQUIRED
    const authChgNoTotp = await ctx.jsonRequest<{ code?: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'BypassedPassword#1',
      }),
    });
    expect(authChgNoTotp.status).toBe(401);
    expect(authChgNoTotp.data.code).toBe('TOTP_REQUIRED');

    const acctChgNoTotp = await ctx.jsonRequest<{ code?: string }>('/api/account/password', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'BypassedPassword#2',
      }),
    });
    expect(acctChgNoTotp.status).toBe(401);
    expect(acctChgNoTotp.data.code).toBe('TOTP_REQUIRED');

    // 通道 A：/api/auth/change-password 携带新鲜 TOTP 改密成功并吊销旧会话与重置码
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: adminRow.id,
      email: adminRow.email,
      codeHash: await sha256Hex('unused-reset-code-1'),
      expiresAt: '2099-12-31 23:59:59',
    });

    const step0Code = await computeTotpCodeAtStep(secret, stepNow - 1);
    const authChgOk = await ctx.jsonRequest<{ ok: boolean; token: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'RotatedAdminPassword#W25A',
        totp_code: step0Code,
      }),
    });
    expect(authChgOk.status).toBe(200);
    expect(
      (await ctx.jsonRequest<{ user: unknown }>('/api/auth/me', { headers: adminAuth })).data.user
    ).toBeNull();
    expect(
      await ctx.db.select().from(passwordResetCodes).where(eq(passwordResetCodes.userId, adminRow.id))
    ).toHaveLength(0);

    // 通道 B：/api/account/password 携带下一周期 TOTP 改密成功并吊销全部会话
    const freshAdminHeaders = { Authorization: `Bearer ${authChgOk.data.token}` };
    const step1Code = await computeTotpCodeAtStep(secret, stepNow);
    const acctChgOk = await ctx.jsonRequest<{ ok: boolean }>('/api/account/password', {
      method: 'PUT',
      headers: freshAdminHeaders,
      body: JSON.stringify({
        current_password: 'RotatedAdminPassword#W25A',
        new_password: 'RotatedAdminPassword#W25B',
        totp_code: step1Code,
      }),
    });
    expect(acctChgOk.status).toBe(200);
    expect(await ctx.db.select().from(userSessions).where(eq(userSessions.userId, adminRow.id))).toHaveLength(
      0
    );

    // 通道 C：/api/auth/reset-password 邮箱验证码 + 2FA 找回改密同步写入 admin.change_password (via: password_reset)
    const rawEmailCode = '654321';
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: adminRow.id,
      email: adminRow.email.toLowerCase(),
      codeHash: await sha256Hex(`pwd-reset:0:${adminRow.email.toLowerCase()}:${rawEmailCode}`),
      expiresAt: '2099-12-31 23:59:59',
    });
    const resetNoTotp = await ctx.jsonRequest<{ code?: string }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: adminRow.email,
        code: rawEmailCode,
        new_password: 'RotatedAdminPassword#W25C',
      }),
    });
    expect(resetNoTotp.status).toBe(401);
    expect(resetNoTotp.data.code).toBe('TOTP_REQUIRED');

    const step2Code = await computeTotpCodeAtStep(secret, stepNow + 1);
    const resetWithTotp = await ctx.jsonRequest<{ ok: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: adminRow.email,
        code: rawEmailCode,
        new_password: 'RotatedAdminPassword#W25C',
        totp_code: step2Code,
      }),
    });
    expect(resetWithTotp.status).toBe(200);

    // 审计表完整记录 3 条 admin.change_password（覆盖 auth_change / account_security / password_reset），无密码明文泄露
    const pwdAuditRows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'admin.change_password'));
    expect(pwdAuditRows).toHaveLength(3);
    const vias = pwdAuditRows.map((r) => (JSON.parse(r.afterJson) as { via?: string }).via).sort();
    expect(vias).toEqual(['account_security', 'auth_change', 'password_reset']);
    const serialized = JSON.stringify(pwdAuditRows);
    expect(serialized).not.toContain('RotatedAdminPassword#W25A');
    expect(serialized).not.toContain('RotatedAdminPassword#W25B');
    expect(serialized).not.toContain('RotatedAdminPassword#W25C');
    expect(serialized).not.toContain('FixtureAdminPassword123!');

    // 普通会员通过 /api/account/password 改密同样原子清理在途 SSO 票据与未使用重置码
    const memberReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w25-member@example.test', password: 'MemberPassword123!' }),
    });
    expect(memberReg.status).toBe(200);
    const memberId = memberReg.data.user.id;
    await ctx.db.insert(tenantSsoTickets).values({
      ticketHash: 'w25-sso-ticket-hash',
      userId: memberId,
      targetAgentId: 1,
      redirectPath: '/agent',
      expiresAt: Date.now() + 60_000,
    });
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: memberId,
      email: 'w25-member@example.test',
      codeHash: await sha256Hex('w25-member-reset'),
      expiresAt: '2099-12-31 23:59:59',
    });

    const memberPwdChg = await ctx.jsonRequest('/api/account/password', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberReg.data.token}` },
      body: JSON.stringify({
        current_password: 'MemberPassword123!',
        new_password: 'MemberPassword456!',
      }),
    });
    expect(memberPwdChg.status).toBe(200);
    expect(
      await ctx.db.select().from(tenantSsoTickets).where(eq(tenantSsoTickets.userId, memberId))
    ).toHaveLength(0);
    expect(
      await ctx.db.select().from(passwordResetCodes).where(eq(passwordResetCodes.userId, memberId))
    ).toHaveLength(0);
  });

  it('3. 工单/风控配置/Webhook/通知权威审计单写去重、子动作路由零伪 targetId 与安全快照零密钥/PII 泄露', async () => {
    await ctx.db.delete(adminAuditLogs);

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W25-AUDIT-1',
        userId: 1,
        contactEmail: 'w25-ticket@example.test',
        category: 'other',
        subject: 'Wave25 审计去重测试工单',
        status: 'open',
      })
      .returning();

    const statusRes = await ctx.jsonRequest(`/api/admin/tickets/${ticket.id}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(statusRes.status).toBe(200);

    // 验证 PUT /api/admin/tickets/:id/status 仅写入 1 条权威日志（无中间件空快照双写）
    const ticketLogs = await ctx.db.select().from(adminAuditLogs);
    expect(ticketLogs).toHaveLength(1);
    expect(ticketLogs[0].action).toBe('ticket.status_update');

    // 风控 5 维阈值更新（含敏感告警收件邮箱 PII，快照仅透出阈值与 alert_emails_configured: true）
    const privateAlertEmail = 'secops-private-alert@corp.example.test';
    const riskCfgRes = await ctx.jsonRequest('/api/admin/risk/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        emergency_mode: 'normal',
        max_cards_5m: 25,
        max_cards_1h: 100,
        max_upstream_daily_spend: 3600,
        review_order_amount_threshold: 300,
        review_order_qty_threshold: 8,
        max_pending_orders_per_ip_10m: 4,
        max_pending_orders_per_email_10m: 4,
        min_cost_guard_enabled: true,
        alert_emails: privateAlertEmail,
      }),
    });
    expect(riskCfgRes.status).toBe(200);

    // OAuth 配置子路由：验证 resolveAdminRouteAuditMeta 解析为 oauth.update.config 且 targetId 为空（不产生 #config 伪实体 ID）
    const oauthClientSecret = 'ghp_w25_oauth_client_secret_xyz';
    const oauthRes = await ctx.jsonRequest('/api/admin/oauth/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        providers: {
          github: {
            enabled: true,
            client_id: 'gh-client-w25',
            client_secret: oauthClientSecret,
          },
        },
      }),
    });
    expect(oauthRes.status).toBe(200);

    // 写入风控急停、IP 黑名单、Webhook（含密钥）、通知配置（含 TG Token）
    const emRes = await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: 'Wave25 演练' }),
    });
    expect(emRes.status).toBe(200);

    const ipRes = await ctx.jsonRequest('/api/admin/risk/ip-blacklist', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ ip_pattern: '198.51.100.0/24', reason: 'Wave25 扫描段封禁' }),
    });
    expect(ipRes.status).toBe(201);

    const webhookSecret = 'whsec_w25_top_secret_999';
    const whRes = await ctx.jsonRequest('/api/admin/webhooks', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        name: 'Wave25 审计钩子',
        url: 'https://hooks.partner.example.com/w25',
        secret: webhookSecret,
        events: ['order.delivered'],
        enabled: true,
        allow_fulfill_override: true,
      }),
    });
    expect(whRes.status).toBe(201);

    const tgSecret = '123456789:W25_SUPER_SECRET_TG_TOKEN';
    const notifyRes = await ctx.jsonRequest('/api/admin/notify-config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        tg_bot_token: tgSecret,
        tg_chat_id: '-100778899',
        events: ['new_order', 'low_stock'],
        low_stock_threshold: 5,
      }),
    });
    expect(notifyRes.status).toBe(200);

    const auditQuery = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?limit=20', { headers: adminAuth });
    expect(auditQuery.status).toBe(200);
    expect(auditQuery.data.logs).toHaveLength(7);

    const oauthLog = auditQuery.data.logs.find((l) => l.action === 'oauth.update.config');
    expect(oauthLog).toBeDefined();
    expect(oauthLog?.targetId).toBe('');

    const byAction = new Map(auditQuery.data.logs.map((l) => [l.action, JSON.parse(l.afterJson)]));
    expect(byAction.get('ticket.status_update')).toEqual({ status: 'resolved' });
    expect(byAction.get('risk.config_update')).toMatchObject({
      emergency_mode: 'normal',
      max_cards_5m: 25,
      max_upstream_daily_spend: 3600,
      min_cost_guard_enabled: true,
      alert_emails_configured: true,
    });
    expect(byAction.get('risk.emergency_switch')).toEqual({
      emergency_mode: 'hold_delivery',
      reason: 'Wave25 演练',
    });
    expect(byAction.get('risk.ip_blacklist_add')).toMatchObject({
      ip_pattern: '198.51.100.0/24',
      reason: 'Wave25 扫描段封禁',
    });
    expect(byAction.get('webhook.create')).toMatchObject({
      url: 'https://hooks.partner.example.com/w25',
      allow_fulfill_override: true,
    });
    expect(byAction.get('notify.config_update')).toMatchObject({
      tg_token_changed: true,
      events: ['new_order', 'low_stock'],
    });

    const csvRes = await ctx.request('/api/admin/audit-logs/csv', { headers: adminAuth });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('ticket.status_update');
    expect(csvText).toContain('risk.config_update');
    expect(csvText).toContain('oauth.update.config');
    expect(csvText).toContain('hold_delivery');
    expect(csvText).toContain('198.51.100.0/24');

    // 零密钥与零私有告警邮箱泄露
    const fullDump = JSON.stringify(auditQuery.data.logs) + csvText;
    expect(fullDump).not.toContain(webhookSecret);
    expect(fullDump).not.toContain(tgSecret);
    expect(fullDump).not.toContain(oauthClientSecret);
    expect(fullDump).not.toContain(privateAlertEmail);
  });
});
