import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminAuditLogs,
  agentTiers,
  passwordResetCodes,
  promoTransactions,
  siteSettings,
  tenantSsoTickets,
  userSessions,
  users,
  userTotpVault,
  walletTransactions,
} from '../../worker/db/schema/index';
import { assertAdminLogin2FaIfEnabled } from '../../worker/domains/auth/admin-2fa.service';
import { rekeyStoredCredentials } from '../../worker/infra/credential-rekey';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep, generateCurrentTotpCode } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 18：管理端 RBAC 与 2FA 闭环加固、并发重置码锁、跨站 SSO 吊销、会员 TOTP 保险箱与定价分栏拆包集成验证', () => {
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

  it('1. 管理员 2FA 闭环加固：开启即清理其他设备旧会话、同周期绑定码解绑重放拦截、多 IP 连续错码锁定、找回密码强制校验 TOTP 及密钥轮换覆盖', async () => {
    // 模拟开启 2FA 前在另一设备已存在第二个管理员活跃会话
    const secondPre2FaLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
      }),
    });
    expect(secondPre2FaLogin.status).toBe(200);
    const stolenPre2FaAuth = { Authorization: `Bearer ${secondPre2FaLogin.data.token}` };

    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    const sessionsBeforeEnable = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, adminRow.id));
    expect(sessionsBeforeEnable.length).toBeGreaterThanOrEqual(2);

    // 开启管理员 2FA：保留当前操作会话，立即清理其他设备旧会话
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminAuth,
    });
    expect(setupRes.status).toBe(200);
    const secret = setupRes.data.secret;
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await generateCurrentTotpCode(secret);

    const enableRes = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    // 当前操作令牌仍有效，而另一设备开启前的旧令牌立即失效（/api/auth/me 为 null，/api/admin/* 为 403）
    const currentCheck = await ctx.jsonRequest('/api/admin/2fa/status', { headers: adminAuth });
    expect(currentCheck.status).toBe(200);
    const stolenMe = await ctx.jsonRequest<{ user: unknown }>('/api/auth/me', { headers: stolenPre2FaAuth });
    expect(stolenMe.data.user).toBeNull();
    const stolenCheck = await ctx.jsonRequest('/api/admin/2fa/status', { headers: stolenPre2FaAuth });
    expect(stolenCheck.status).toBe(403);

    // 未重新登录直接重放刚用于 enable 的同一周期验证码关闭 2FA -> 401 拒绝
    const replayEnableToDisable = await ctx.jsonRequest('/api/admin/2fa/disable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ code: enableCode }),
    });
    expect(replayEnableToDisable.status).toBe(401);

    // 分布式多 IP 连续 5 次错误 TOTP 触发账户级 300 秒 429 锁定
    for (let idx = 1; idx <= 4; idx += 1) {
      const wrongRes = await ctx.jsonRequest('/api/auth/login', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': `198.51.100.${idx}` },
        body: JSON.stringify({
          email: 'test-operator@example.test',
          password: 'FixtureAdminPassword123!',
          totp_code: '000000',
        }),
      });
      expect(wrongRes.status).toBe(401);
    }
    const fifthLockRes = await ctx.jsonRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.99' },
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: '000000',
      }),
    });
    expect(fifthLockRes.status).toBe(429);

    // 锁定期间即使换新 IP 提交正确 TOTP 也保持 429 拒绝
    const blockedValidDuringLock = await ctx.jsonRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.77' },
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: enableCode,
      }),
    });
    expect(blockedValidDuringLock.status).toBe(429);

    // 清除测试锁定键后验证找回密码链路必须同步校验管理员 TOTP
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, `admin_totp_lock:${adminRow.id}`));

    // 已开启 2FA 的管理员通过邮箱验证码找回密码时，缺少 totp_code 返回 401 TOTP_REQUIRED，携带新鲜 totp_code 方可改密
    const resetOtp = '654321';
    const resetHash = await sha256Hex(`pwd-reset:0:test-operator@example.test:${resetOtp}`);
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: adminRow.id,
      email: 'test-operator@example.test',
      codeHash: resetHash,
      expiresAt: '2099-12-31 23:59:59',
    });

    const resetWithoutTotp = await ctx.jsonRequest<{ code?: string }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        code: resetOtp,
        new_password: 'RotatedAdminPassword123!',
      }),
    });
    expect(resetWithoutTotp.status).toBe(401);
    expect(resetWithoutTotp.data.code).toBe('TOTP_REQUIRED');

    const freshResetTotp = await computeTotpCodeAtStep(secret, stepNow + 1);
    const resetWithTotp = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        code: resetOtp,
        new_password: 'RotatedAdminPassword123!',
        totp_code: freshResetTotp,
      }),
    });
    expect(resetWithTotp.status).toBe(200);

    // DATA_ENCRYPTION_KEYS 密钥轮换覆盖 users.totpSecretEnc，旧密钥退役后 2FA 校验依然正常
    const k2Raw = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, idx) => idx + 70)));
    const rotatedEnv = {
      ...ctx.env,
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k2',
        keys: {
          dev: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
          k2: k2Raw,
        },
      }),
    };
    const rekeyReport = await rekeyStoredCredentials(rotatedEnv, 50);
    expect(rekeyReport.failed).toBe(0);

    const [adminAfterRekey] = await ctx.db.select().from(users).where(eq(users.id, adminRow.id)).limit(1);
    expect(adminAfterRekey.totpSecretEnc.startsWith('v3.k2.')).toBe(true);

    // 退役旧 dev 密钥，仅保留 k2 密钥后验证 assertAdminLogin2FaIfEnabled（使用 stepNow - 1 错峰窗口）
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, `admin_totp_last_step:${adminRow.id}`));
    const k2OnlyEnv = {
      ...ctx.env,
      DATA_ENCRYPTION_KEY: '',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k2',
        keys: { k2: k2Raw },
      }),
    };
    const codeForK2Verify = await computeTotpCodeAtStep(secret, stepNow - 1);
    await expect(
      assertAdminLogin2FaIfEnabled(k2OnlyEnv, adminAfterRekey, codeForK2Verify)
    ).resolves.toBeUndefined();
  });

  it('2. 并发重置码原子防暴破、会话吊销/拉黑联动清理在途跨站 SSO 票据与删号零孤儿凭证', async () => {
    // 注册会员并写入 1 条有效密码重置码，发起 15 并发错误尝试，原子 SQL 门禁锁定 5 次上限并永久作废该验证码
    const memberReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w18-member@example.test', password: 'Password123!' }),
    });
    expect(memberReg.status).toBe(200);
    const memberId = memberReg.data.user.id;

    const realCode = '839201';
    const realHash = await sha256Hex(`pwd-reset:0:w18-member@example.test:${realCode}`);
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: memberId,
      email: 'w18-member@example.test',
      codeHash: realHash,
      expiresAt: '2099-12-31 23:59:59',
    });

    const concurrentBruteResults = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        ctx.jsonRequest('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'CF-Connecting-IP': `198.51.101.${idx + 1}` },
          body: JSON.stringify({
            email: 'w18-member@example.test',
            code: String(100000 + idx),
            new_password: 'BruteForcedPassword123!',
          }),
        })
      )
    );
    const validationRejects = concurrentBruteResults.filter((r) => r.status === 400).length;
    const lockedRejects = concurrentBruteResults.filter((r) => r.status === 429).length;
    expect(validationRejects).toBe(5);
    expect(lockedRejects).toBe(10);

    // 5 次额度耗尽后即使提交真实 6 位验证码也必须返回 429 拒绝
    const lateCorrectAttempt = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.101.250' },
      body: JSON.stringify({
        email: 'w18-member@example.test',
        code: realCode,
        new_password: 'LatePassword123!',
      }),
    });
    expect(lateCorrectAttempt.status).toBe(429);

    // 开通分站站长后签发 60 秒跨站 SSO 票据；总控执行强制下线或拉黑后，在途 SSO 票据立即失效无法换取分站会话
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w18-tier',
        name: 'Wave18 代理',
        levelRank: 1,
        minRecharge: 50,
        discountRate: 0.85,
      })
      .returning();

    const agentReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w18-agent@example.test', password: 'Password123!' }),
    });
    const agentUserId = agentReg.data.user.id;
    let agentToken = agentReg.data.token;
    await ctx.db.update(users).set({ balance: 200 }).where(eq(users.id, agentUserId));

    const openAgent = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ target_tier_id: tier.id, payment_method: 'balance' }),
    });
    expect(openAgent.status).toBe(200);
    const agentSlug = openAgent.data.agent.slug;

    const sso1 = await ctx.jsonRequest<{ ticket: string }>('http://localhost/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(sso1.status).toBe(200);

    const revokeRes = await ctx.jsonRequest(`/api/admin/members/${agentUserId}/revoke-sessions`, {
      method: 'POST',
      headers: adminAuth,
    });
    expect(revokeRes.status).toBe(200);

    const exchangeAfterRevoke = await ctx.jsonRequest(`http://${agentSlug}.localhost/api/auth/sso/exchange`, {
      method: 'POST',
      body: JSON.stringify({ ticket: sso1.data.ticket }),
    });
    expect(exchangeAfterRevoke.status).toBe(401);

    // 重新登录再签发一张 SSO 票据，随后总控拉黑该站长 -> 票据同样立即作废
    const relogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'w18-agent@example.test', password: 'Password123!' }),
    });
    expect(relogin.status).toBe(200);
    agentToken = relogin.data.token;

    const sso2 = await ctx.jsonRequest<{ ticket: string }>('http://localhost/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(sso2.status).toBe(200);

    const banRes = await ctx.jsonRequest(`/api/admin/members/${agentUserId}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'blacklisted', reason: '风控封禁测试' }),
    });
    expect(banRes.status).toBe(200);

    const exchangeAfterBan = await ctx.jsonRequest(`http://${agentSlug}.localhost/api/auth/sso/exchange`, {
      method: 'POST',
      body: JSON.stringify({ ticket: sso2.data.ticket }),
    });
    expect(exchangeAfterBan.status).toBe(401);

    // 删除纯净会员账号同步清理 userTotpVault、passwordResetCodes 与 tenantSsoTickets，零孤儿凭证残留
    const addVault = await ctx.jsonRequest('/api/account/totp-vault', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberReg.data.token}` },
      body: JSON.stringify({
        issuer: 'GitHub',
        account_name: 'w18-member',
        secret: 'JBSWY3DPEHPK3PXP',
      }),
    });
    expect(addVault.status).toBe(200);

    await ctx.db.insert(tenantSsoTickets).values({
      ticketHash: 'orphan-sso-hash-w18',
      userId: memberId,
      targetAgentId: openAgent.data.agent.id,
      redirectPath: '/agent',
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    });

    // 清空默认注册体验金以模拟无财务关联纯净会员
    await ctx.db.update(users).set({ balance: 0, promoBalance: 0 }).where(eq(users.id, memberId));
    await ctx.db.delete(promoTransactions).where(eq(promoTransactions.userId, memberId));
    await ctx.db.delete(walletTransactions).where(eq(walletTransactions.userId, memberId));

    const delMember = await ctx.jsonRequest(`/api/admin/members/${memberId}`, {
      method: 'DELETE',
      headers: adminAuth,
    });
    expect(delMember.status).toBe(200);

    const orphanVault = await ctx.db.select().from(userTotpVault).where(eq(userTotpVault.userId, memberId));
    const orphanReset = await ctx.db
      .select()
      .from(passwordResetCodes)
      .where(eq(passwordResetCodes.userId, memberId));
    const orphanSso = await ctx.db
      .select()
      .from(tenantSsoTickets)
      .where(eq(tenantSsoTickets.userId, memberId));
    expect(orphanVault).toHaveLength(0);
    expect(orphanReset).toHaveLength(0);
    expect(orphanSso).toHaveLength(0);
  });

  it('3. 会员云端 2FA 密钥箱 D1 12 行安全分块、重复密钥去重、100 条容量配额与管理端审计去重', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w18-vault@example.test', password: 'Password123!' }),
    });
    expect(reg.status).toBe(200);
    const memberAuth = { Authorization: `Bearer ${reg.data.token}` };

    const makeSecret = (n: number): string => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      let suffix = '';
      let rem = n;
      for (let idx = 0; idx < 4; idx += 1) {
        suffix = alphabet[rem % 32] + suffix;
        rem = Math.floor(rem / 32);
      }
      return `JBSWY3DPEHPK${suffix}`;
    };

    // 单次批量导入 30 条（突破旧版 17 条×6 列 > 100 变量 D1 上限）并夹带 5 条重复密钥，仅精确入库 30 条
    const first30 = Array.from({ length: 30 }, (_, idx) => ({
      issuer: `Service-${idx + 1}`,
      account_name: `acct-${idx + 1}@example.test`,
      secret: makeSecret(idx + 1),
      digits: 6 as const,
      period: 30 as const,
    }));
    const batchWithDupes = await ctx.jsonRequest<{ imported: number }>('/api/account/totp-vault/batch', {
      method: 'POST',
      headers: memberAuth,
      body: JSON.stringify({ items: [...first30, ...first30.slice(0, 5)] }),
    });
    expect(batchWithDupes.status).toBe(200);
    expect(batchWithDupes.data.imported).toBe(30);

    // 单条新增已存在密钥 -> 409 冲突拦截
    const dupSingle = await ctx.jsonRequest('/api/account/totp-vault', {
      method: 'POST',
      headers: memberAuth,
      body: JSON.stringify({
        issuer: 'DuplicateService',
        account_name: 'dup@example.test',
        secret: makeSecret(1),
      }),
    });
    expect(dupSingle.status).toBe(409);

    // 继续补满至 100 条上限（+40 +30），随后第 101 条触发 400 配额拦截
    const next40 = Array.from({ length: 40 }, (_, idx) => ({
      issuer: `Service-${idx + 31}`,
      account_name: `acct-${idx + 31}@example.test`,
      secret: makeSecret(idx + 31),
    }));
    const next30 = Array.from({ length: 30 }, (_, idx) => ({
      issuer: `Service-${idx + 71}`,
      account_name: `acct-${idx + 71}@example.test`,
      secret: makeSecret(idx + 71),
    }));
    expect(
      (
        await ctx.jsonRequest<{ imported: number }>('/api/account/totp-vault/batch', {
          method: 'POST',
          headers: memberAuth,
          body: JSON.stringify({ items: next40 }),
        })
      ).data.imported
    ).toBe(40);
    expect(
      (
        await ctx.jsonRequest<{ imported: number }>('/api/account/totp-vault/batch', {
          method: 'POST',
          headers: memberAuth,
          body: JSON.stringify({ items: next30 }),
        })
      ).data.imported
    ).toBe(30);

    const overQuotaSingle = await ctx.jsonRequest('/api/account/totp-vault', {
      method: 'POST',
      headers: memberAuth,
      body: JSON.stringify({
        issuer: 'Overflow-101',
        account_name: 'overflow@example.test',
        secret: makeSecret(101),
      }),
    });
    expect(overQuotaSingle.status).toBe(400);

    const overQuotaBatch = await ctx.jsonRequest('/api/account/totp-vault/batch', {
      method: 'POST',
      headers: memberAuth,
      body: JSON.stringify({
        items: [{ issuer: 'OverflowBatch', account_name: 'ob@example.test', secret: makeSecret(102) }],
      }),
    });
    expect(overQuotaBatch.status).toBe(400);

    // 管理端 notify-config、webhooks 与 risk/config 各自仅产生 1 条富快照业务审计，消除中间件空快照双写
    await ctx.db.delete(adminAuditLogs);

    const notifyRes = await ctx.jsonRequest('/api/admin/notify-config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        tg_chat_id: '-10099887766',
        events: ['new_order', 'low_stock'],
        low_stock_threshold: 8,
      }),
    });
    expect(notifyRes.status).toBe(200);

    const whRes = await ctx.jsonRequest<{ item: { id: number } }>('/api/admin/webhooks', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        name: 'Wave18 审计去重测试钩子',
        url: 'https://hooks.partner.example.com/w18',
        secret: 'whsec_w18_audit_dedupe',
        events: ['order.delivered'],
        enabled: true,
      }),
    });
    expect(whRes.status).toBe(201);

    const riskRes = await ctx.jsonRequest('/api/admin/risk/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        emergency_mode: 'normal',
        max_cards_5m: 25,
        max_cards_1h: 100,
        max_upstream_daily_spend: 3000,
        review_order_amount_threshold: 400,
        review_order_qty_threshold: 8,
        max_pending_orders_per_ip_10m: 5,
        max_pending_orders_per_email_10m: 5,
        min_cost_guard_enabled: true,
        alert_emails: 'ops@example.test',
      }),
    });
    expect(riskRes.status).toBe(200);

    const auditRows = await ctx.db.select().from(adminAuditLogs);
    expect(auditRows).toHaveLength(3);
    expect(auditRows.map((r) => r.action).sort()).toEqual([
      'notify.config_update',
      'risk.config_update',
      'webhook.create',
    ]);
  });

  it('4. 前端工作台拆包守卫：AgentPricingPanel 拆出按需异步子块 AgentPricingSkuTable 且 TwoFactorPage 接入后台标签页节流', () => {
    const pricingCardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/features/agent/pricing/AgentPricingProductCard.tsx'),
      'utf8'
    );
    expect(pricingCardSrc).toContain("import('./AgentPricingSkuTable')");
    expect(pricingCardSrc).toContain('lazy(loadAgentPricingSkuTable)');

    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (fs.existsSync(assetsDir)) {
      const files = fs.readdirSync(assetsDir);
      const pricingMain = files.find((f) => /^AgentPricingPanel-[A-Za-z0-9_-]+\.js$/.test(f));
      const pricingSkuTable = files.find((f) => /^AgentPricingSkuTable-[A-Za-z0-9_-]+\.js$/.test(f));
      expect(pricingMain).toBeDefined();
      expect(pricingSkuTable).toBeDefined();

      const mainSize = fs.statSync(path.join(assetsDir, pricingMain as string)).size;
      const skuTableSize = fs.statSync(path.join(assetsDir, pricingSkuTable as string)).size;
      // 拆出按需 SKU 定价明细表后的主面板体积上限
      expect(mainSize).toBeLessThan(30_000);
      expect(skuTableSize).toBeGreaterThan(2_500);
      expect(skuTableSize).toBeLessThan(10_000);
    }

    const twoFactorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/features/totp/TwoFactorPage.tsx'),
      'utf8'
    );
    expect(twoFactorSrc).toContain('visibilitychange');
    expect(twoFactorSrc).toContain("document.visibilityState === 'hidden'");
  });
});
