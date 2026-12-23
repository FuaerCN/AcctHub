import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, products, users } from '../../worker/db/schema/index';
import { computeTotpCodeAtStep, generateCurrentTotpCode } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 6 对抗回归：管理端 RBAC、2FA 防重放与高敏操作审计闭环', () => {
  let ctx: TestAppContext;

  beforeEach(() => {
    ctx = createTestApp();
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 2FA 拦截非法/弱 Base32 密钥 + 严禁重放登录验证码关闭 2FA + 审计精准记录 enable/disable', async () => {
    const adminHeaders = await ctx.adminHeaders();

    // 1.1 非法 Base32 字符（若未拦截将导致 decodeBase32 为空并 500 崩溃）
    for (const badSecret of ['0000000000000000', '!!!!!!!!!!!!!!!!', 'A!!!!!!!!!!!!!!!']) {
      const badRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ secret: badSecret, code: '123456' }),
      });
      expect(badRes.status).toBe(400);
    }

    // 1.2 正常 setup & enable
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(setupRes.status).toBe(200);

    const stepNow = Math.floor(Date.now() / 30_000);
    const currentCode = await generateCurrentTotpCode(setupRes.data.secret);
    const enableRes = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret: setupRes.data.secret, code: currentCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    // 1.3 使用 currentCode 登录成功并消费该时间步长
    const loginRes = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: currentCode,
      }),
    });
    expect(loginRes.status).toBe(200);

    // 1.4 立即重放刚用于登录的同一 currentCode 尝试关闭 2FA，必须 401 拒绝
    const replayDisable = await ctx.jsonRequest('/api/admin/2fa/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginRes.data.token}` },
      body: JSON.stringify({ code: currentCode }),
    });
    expect(replayDisable.status).toBe(401);

    const statusStillOn = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/status', {
      headers: { Authorization: `Bearer ${loginRes.data.token}` },
    });
    expect(statusStillOn.data.enabled).toBe(true);

    // 1.5 使用下一时间步长新验证码成功关闭 2FA
    const freshNextCode = await computeTotpCodeAtStep(setupRes.data.secret, stepNow + 1);
    const okDisable = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginRes.data.token}` },
      body: JSON.stringify({ code: freshNextCode }),
    });
    expect(okDisable.status).toBe(200);
    expect(okDisable.data.enabled).toBe(false);

    // 1.6 审计日志精准记录 2fa.enable 与 2fa.disable，targetId 为空且安全快照透出 enabled 状态
    const auditRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetType: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?target_type=2fa', {
      headers: { Authorization: `Bearer ${loginRes.data.token}` },
    });
    expect(auditRes.status).toBe(200);
    const enableLog = auditRes.data.logs.find((l) => l.action === '2fa.enable');
    const disableLog = auditRes.data.logs.find((l) => l.action === '2fa.disable');
    expect(enableLog).toBeDefined();
    expect(enableLog?.targetId).toBe('');
    expect(JSON.parse(enableLog?.afterJson || '{}')).toEqual({ enabled: true });
    expect(disableLog).toBeDefined();
    expect(disableLog?.targetId).toBe('');
    expect(JSON.parse(disableLog?.afterJson || '{}')).toEqual({ enabled: false });
  });

  it('2. 管理端 RBAC 封堵免原密码自改管理员密码、管理员互踢，以及降级管理员旧令牌双向失效', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const [primaryAdmin] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(primaryAdmin).toBeDefined();

    // 2.1 禁止通过会员代重置接口免原密码修改管理员自身密码
    const selfReset = await ctx.jsonRequest(`/api/admin/members/${primaryAdmin.id}/password`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ new_password: 'HijackedPassword#2026' }),
    });
    expect(selfReset.status).toBe(403);

    // 2.2 新增第二名管理员，禁止通过会员接口互踢下线
    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'peer-admin@example.com', password: 'Password123!' }),
    });
    await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, reg2.data.user.id));

    const kickPeer = await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/revoke-sessions`, {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(kickPeer.status).toBe(403);

    // 2.3 管理员登录后在数据库中被降级为 user，原 admin JWT 必须立即双端失效
    const loginPeer = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'peer-admin@example.com', password: 'Password123!' }),
    });
    expect(loginPeer.status).toBe(200);

    await ctx.db.update(users).set({ role: 'user' }).where(eq(users.id, reg2.data.user.id));

    const meAfterDemote = await ctx.jsonRequest<{ user: unknown }>('/api/auth/me', {
      headers: { Authorization: `Bearer ${loginPeer.data.token}` },
    });
    expect(meAfterDemote.status).toBe(200);
    expect(meAfterDemote.data.user).toBeNull();

    const adminAfterDemote = await ctx.jsonRequest('/api/admin/overview', {
      headers: { Authorization: `Bearer ${loginPeer.data.token}` },
    });
    expect(adminAfterDemote.status).toBe(403);
  });

  it('3. 高敏明文卡密导出强制入审不泄密 + 会员调账单条权威审计且保留安全快照', async () => {
    const adminHeaders = await ctx.adminHeaders();

    // 3.1 准备商品与 2 条明文卡密并执行导出
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: 1,
        title: 'Wave6 审计商品',
        slug: 'wave6-audit-prod',
      })
      .returning();
    const secretCard1 = 'W6-SECRET-CARD-ALPHA-9981';
    const secretCard2 = 'W6-SECRET-CARD-BETA-9982';
    const imp = await ctx.jsonRequest<{ imported: number }>(`/api/admin/products/${prod.id}/cards`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ lines: `${secretCard1}\n${secretCard2}` }),
    });
    expect(imp.status).toBe(200);
    expect(imp.data.imported).toBe(2);

    const exportRes = await ctx.request(`/api/admin/products/${prod.id}/cards/export`, {
      headers: adminHeaders,
    });
    expect(exportRes.status).toBe(200);
    expect(await exportRes.text()).toContain(secretCard1);

    const exportAuditRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetType: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=products.export_cards', { headers: adminHeaders });
    expect(exportAuditRes.status).toBe(200);
    expect(exportAuditRes.data.logs).toHaveLength(1);
    expect(exportAuditRes.data.logs[0].targetId).toBe(String(prod.id));
    expect(JSON.parse(exportAuditRes.data.logs[0].afterJson)).toEqual({ exported_count: 2 });
    expect(JSON.stringify(exportAuditRes.data.logs)).not.toContain(secretCard1);
    expect(JSON.stringify(exportAuditRes.data.logs)).not.toContain(secretCard2);

    // 3.2 会员人工调账：仅写入 1 条权威日志（无中间件空快照重复双写），且查询接口保留 delta/balance/ref_no/reason
    const member = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w6-member@example.com', password: 'Password123!' }),
    });
    const adj = await ctx.jsonRequest<{ ref_no: string; balance: number }>(
      `/api/admin/members/${member.data.user.id}/adjust-balance`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ amount: 50, reason: 'Wave6 售后补偿' }),
      }
    );
    expect(adj.status).toBe(200);

    const rawRows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.targetId, String(member.data.user.id)));
    expect(rawRows).toHaveLength(1);
    expect(rawRows[0].action).toBe('member.adjust_balance');

    const auditQuery = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=member.adjust_balance', { headers: adminHeaders });
    expect(auditQuery.status).toBe(200);
    const snap = JSON.parse(auditQuery.data.logs[0].afterJson);
    expect(snap).toMatchObject({
      delta: 50,
      balance: adj.data.balance,
      ref_no: adj.data.ref_no,
      reason: 'Wave6 售后补偿',
    });
  });
});
