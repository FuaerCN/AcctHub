import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { agents, orders, userSessions, users, walletTransactions } from '../../worker/db/schema/index';
import {
  commitNonAdminMemberBalanceAdjustRepo,
  deleteCleanMemberRepo,
} from '../../worker/domains/admin/admin.members.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

async function registerMember(ctx: TestAppContext, email: string, password: string) {
  const res = await ctx.jsonRequest<{ user: { id: number }; token: string }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password, displayName: email.split('@')[0] }),
  });
  expect(res.status).toBe(200);
  return { userId: res.data.user.id, token: res.data.token };
}

describe('Wave 72：管理端 RBAC SQL 防越权、2FA 启用码改密防重放与结构化审计留痕', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  it('1. deleteCleanMemberRepo 在 SQL 层原子拦截非零余额、历史订单、流水或代理绑定会员，并保留子表会话', async () => {
    ctx = createTestApp({ SANDBOX_MODE: 'false' });
    const { userId: balanceUserId } = await registerMember(ctx, 'w72-bal@test.local', 'Pass1234!');
    const { userId: orderUserId } = await registerMember(ctx, 'w72-ord@test.local', 'Pass1234!');
    const { userId: agentUserId } = await registerMember(ctx, 'w72-agt@test.local', 'Pass1234!');
    const { userId: cleanUserId } = await registerMember(ctx, 'w72-clean@test.local', 'Pass1234!');

    await ctx.db.update(users).set({ balance: 12.5 }).where(eq(users.id, balanceUserId));
    await ctx.db.insert(orders).values({
      orderNo: 'W72-ORD-0001',
      userId: orderUserId,
      contactEmail: 'w72-ord@test.local',
      productId: 1,
      productTitle: 'Test Item',
      quantity: 1,
      unitPrice: 10,
      totalAmount: 10,
      status: 'pending',
    });
    await ctx.db.insert(agents).values({
      userId: agentUserId,
      slug: 'w72sub',
      brandName: 'W72 Sub Agent',
      apiKey: 'ak_w72_sub_1',
      status: 'active',
      commissionRate: 0.1,
      markupPercent: 0,
    });

    // 非零余额 / 有订单 / 有代理身份均在 SQL 层原位拒删，且用户与会话完好保留
    expect(await deleteCleanMemberRepo(ctx.db, balanceUserId)).toBe(false);
    expect(await deleteCleanMemberRepo(ctx.db, orderUserId)).toBe(false);
    expect(await deleteCleanMemberRepo(ctx.db, agentUserId)).toBe(false);

    const [balRow] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, balanceUserId));
    const balSessions = await ctx.db
      .select({ userId: userSessions.userId })
      .from(userSessions)
      .where(eq(userSessions.userId, balanceUserId));
    expect(balRow?.id).toBe(balanceUserId);
    expect(balSessions.length).toBeGreaterThan(0);

    // 真正无余额且无财务/订单/代理绑定的普通会员可原子清理
    expect(await deleteCleanMemberRepo(ctx.db, cleanUserId)).toBe(true);
    const [cleanRow] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, cleanUserId));
    const cleanSessions = await ctx.db
      .select({ userId: userSessions.userId })
      .from(userSessions)
      .where(eq(userSessions.userId, cleanUserId));
    expect(cleanRow).toBeUndefined();
    expect(cleanSessions).toHaveLength(0);
  });

  it('2. commitNonAdminMemberBalanceAdjustRepo 在 SQL 层拦截对管理员账号的余额调账，保障账本零漂移', async () => {
    ctx = createTestApp({ SANDBOX_MODE: 'false' });
    await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select({ id: users.id, balance: users.balance })
      .from(users)
      .where(eq(users.role, 'admin'))
      .limit(1);
    expect(adminRow).toBeTruthy();

    const adminRes = await commitNonAdminMemberBalanceAdjustRepo(ctx.db, {
      userId: adminRow.id,
      amount: 50,
      refNo: 'W72-ADMIN-ADJ-1',
      note: 'should-be-blocked',
    });
    expect(adminRes.applied).toBe(false);

    const [adminAfter] = await ctx.db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.id, adminRow.id))
      .limit(1);
    const adminTxs = await ctx.db
      .select({ id: walletTransactions.id })
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, adminRow.id));
    expect(Number(adminAfter?.balance ?? 0)).toBe(Number(adminRow.balance ?? 0));
    expect(adminTxs).toHaveLength(0);

    // 普通会员正常调账仍可原子落账
    const { userId: memberId } = await registerMember(ctx, 'w72-adj-ok@test.local', 'Pass1234!');
    const memberRes = await commitNonAdminMemberBalanceAdjustRepo(ctx.db, {
      userId: memberId,
      amount: 25,
      refNo: 'W72-MEM-ADJ-1',
      note: 'valid-member-adjust',
    });
    expect(memberRes.applied).toBe(true);
    const [memberAfter] = await ctx.db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.id, memberId))
      .limit(1);
    expect(Number(memberAfter?.balance ?? 0)).toBe(25);
  });

  it('3. 管理员开启 2FA 后，同一 30 秒窗口内的启用码禁止重放用于个人改密，下一步动态码放行', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(setupRes.status).toBe(200);

    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(setupRes.data.secret, stepNow);
    const enableRes = await ctx.jsonRequest<{ ok: boolean; enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret: setupRes.data.secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    // 重新登录管理员获取最新会话（开启 2FA 已吊销旧会话）
    const loginRes = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: enableCode,
      }),
    });
    expect(loginRes.status).toBe(200);
    const freshAdminHeaders = { Authorization: `Bearer ${loginRes.data.token}` };

    // 重放与启用 2FA 相同步长的验证码修改密码 -> 必须 401 拦截
    const replayChangeRes = await ctx.jsonRequest<{ error?: { code?: string } }>(
      '/api/auth/change-password',
      {
        method: 'POST',
        headers: freshAdminHeaders,
        body: JSON.stringify({
          current_password: 'FixtureAdminPassword123!',
          new_password: 'AdminNewPassword456!',
          totp_code: enableCode,
        }),
      }
    );
    expect(replayChangeRes.status).toBe(401);

    // 使用新步长动态码（stepNow + 1）修改密码 -> 放行成功
    const nextCode = await computeTotpCodeAtStep(setupRes.data.secret, stepNow + 1);
    const okChangeRes = await ctx.jsonRequest<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      headers: freshAdminHeaders,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'AdminNewPassword456!',
        totp_code: nextCode,
      }),
    });
    expect(okChangeRes.status).toBe(200);
    expect(okChangeRes.data.ok).toBe(true);
  });

  it('4. 审计日志查询保留 member.revoke_sessions、member.reset_password 与 member.delete 的结构化 afterJson 快照', async () => {
    ctx = createTestApp({ SANDBOX_MODE: 'false' });
    const adminHeaders = await ctx.adminHeaders();
    const { userId } = await registerMember(ctx, 'w72-audit-target@test.local', 'Pass1234!');

    const revokeRes = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/members/${userId}/revoke-sessions`, {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(revokeRes.status).toBe(200);

    const resetRes = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/members/${userId}/password`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ new_password: 'NewUserPass789!' }),
    });
    expect(resetRes.status).toBe(200);

    const delRes = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/members/${userId}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);

    const logsRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?limit=20', {
      method: 'GET',
      headers: adminHeaders,
    });
    expect(logsRes.status).toBe(200);

    const byAction = new Map(
      logsRes.data.logs
        .filter((i) => i.targetId === String(userId))
        .map((i) => [i.action, JSON.parse(i.afterJson)])
    );
    expect(byAction.get('member.revoke_sessions')).toEqual({ sessions_revoked: true });
    expect(byAction.get('member.reset_password')).toEqual({ sessions_revoked: true });
    expect(byAction.get('member.delete')).toEqual({ deleted: true, role: 'user' });
  });
});
