import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, userSessions, users } from '../../worker/db/schema/index';
import { enableAdminTotpRepo, rotateUserSessionRepo } from '../../worker/domains/auth/auth.security.repo';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { queryAdminAuditLogs, recordAdminAudit } from '../../worker/infra/audit';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { encryptSecret } from '../../worker/infra/crypto';
import { computeTotpCodeAtStep, verifyTotpCodeWithStep } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 129：管理端 RBAC 会话签发 CAS、TOTP 边界与审计 CSV 精准计数加固', () => {
  let ctx: TestAppContext;
  let adminUser: typeof users.$inferSelect;

  beforeEach(async () => {
    ctx = await createTestApp();
    const passHash = await hashPassword('AdminW129#2026!');
    const [created] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w129-admin@example.test',
        displayName: 'W129 Admin',
        passwordHash: passHash,
        role: 'admin',
        status: 'active',
        totpEnabled: 0,
        totpSecretEnc: '',
        sessionVersion: 1,
      })
      .returning();
    adminUser = created;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 管理员登录会话签发 (issueAuthSession/rotateUserSessionRepo) 在并发开启 2FA、降权或封禁后必须被 SQL CAS 原子拦截且不留孤儿会话', async () => {
    // 场景 A：并发开启 2FA（totpEnabled: 0 -> 1, sessionVersion: 1 -> 2）后，旧快照尝试签发管理员会话必须抛 409 且零落库
    const encSecret = await encryptSecret(ctx.env, 'JBSWY3DPEHPK3PXP', `admin-totp:${adminUser.id}`);
    expect(await enableAdminTotpRepo(ctx.db, adminUser.id, encSecret, 2000, null)).toBe(true);

    await expect(
      issueAuthSession(
        ctx.db,
        ctx.env,
        { id: adminUser.id, role: 'admin', siteAgentId: 0, sessionVersion: 1 },
        0,
        { expectedRole: 'admin', expectedTotpEnabled: 0, requireActiveStatus: true }
      )
    ).rejects.toMatchObject({ status: 409 });

    const orphanSessions = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, adminUser.id));
    expect(orphanSessions).toHaveLength(0);

    // 场景 B：即使 sessionVersion=2 匹配，若 expectedTotpEnabled=0 与库内 1 不符，同样被 SQL CAS 拒绝
    const mismatchedTotp = await rotateUserSessionRepo(ctx.db, {
      userId: adminUser.id,
      tokenHash: 'hash-mismatch-totp',
      sessionVersion: 2,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      now: Math.floor(Date.now() / 1000),
      guard: { expectedRole: 'admin', expectedTotpEnabled: 0, requireActiveStatus: true },
    });
    expect(mismatchedTotp).toBe(false);

    // 场景 C：状态、角色、sessionVersion 与 totpEnabled 完全一致时正常签发
    const validToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: adminUser.id, role: 'admin', siteAgentId: 0, sessionVersion: 2 },
      0,
      { expectedRole: 'admin', expectedTotpEnabled: 1, requireActiveStatus: true }
    );
    expect(validToken.length).toBeGreaterThan(20);
    const activeSessions = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, adminUser.id));
    expect(activeSessions).toHaveLength(1);
  });

  it('2. verifyTotpCodeWithStep 在纪元初步长 (nowMs < 30_000) 自动跳过负数步长且正常校验步长 0/1 验证码', async () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const step0Code = await computeTotpCodeAtStep(secret, 0);
    const step1Code = await computeTotpCodeAtStep(secret, 1);

    const check0 = await verifyTotpCodeWithStep(secret, step0Code, 5_000);
    expect(check0.valid).toBe(true);
    expect(check0.step).toBe(0);

    const check1 = await verifyTotpCodeWithStep(secret, step1Code, 5_000);
    expect(check1.valid).toBe(true);
    expect(check1.step).toBe(1);

    const invalid = await verifyTotpCodeWithStep(secret, '000000', 5_000);
    if (step0Code !== '000000' && step1Code !== '000000') {
      expect(invalid).toEqual({ valid: false, step: null });
    }
  });

  it('3. recordAdminAudit 递归脱敏 card_key/cdk_codes/replacement_cards/passphrase，且 queryAdminAuditLogs 对非整数/NaN 参数安全钳位', async () => {
    await recordAdminAudit(
      ctx.db,
      {
        actorUserId: adminUser.id,
        actorEmail: adminUser.email,
        actorRole: 'admin',
        ip: '127.0.0.1',
        userAgent: 'vitest',
        requestId: 'req-w129-redact',
      },
      {
        action: 'ticket.after_sale_replace',
        targetType: 'ticket',
        targetId: 'TKT-W129',
        summary: '验证卡密与口令扩展脱敏字段',
        before: {
          card_key: 'PLAIN-CARD-KEY-123',
          passphrase: 'SUPER-SECRET-PASSPHRASE',
        },
        after: {
          source: 'local',
          quantity: 1,
          nested: {
            cdk_codes: ['CDK-RAW-001'],
            replacement_cards: ['REPL-CARD-999'],
          },
        },
      }
    );

    const rawRows = await ctx.db.select().from(adminAuditLogs).where(eq(adminAuditLogs.targetId, 'TKT-W129'));
    expect(rawRows).toHaveLength(1);
    expect(rawRows[0]?.beforeJson).not.toContain('PLAIN-CARD-KEY-123');
    expect(rawRows[0]?.beforeJson).not.toContain('SUPER-SECRET-PASSPHRASE');
    expect(rawRows[0]?.afterJson).not.toContain('CDK-RAW-001');
    expect(rawRows[0]?.afterJson).not.toContain('REPL-CARD-999');

    const queried = await queryAdminAuditLogs(ctx.db, {
      action: '',
      q: '',
      days: Number.NaN,
      limit: 1.9,
      target_type: 'ticket',
    });
    expect(queried).toHaveLength(1);
    expect(queried[0]?.targetId).toBe('TKT-W129');
  });

  it('4. GET /api/admin/audit-logs/csv 遇到含多行换行符的引用单元格时，中间件审计仍准确统计逻辑 exported_rows', async () => {
    await recordAdminAudit(
      ctx.db,
      {
        actorUserId: adminUser.id,
        actorEmail: adminUser.email,
        actorRole: 'admin',
        ip: '127.0.0.1',
        userAgent: 'vitest',
        requestId: 'req-w129-multiline',
      },
      {
        action: 'member.adjust_balance',
        targetType: 'w129_csv_test',
        targetId: '9001',
        summary: '第一行调账说明\n第二行补充说明\r\n第三行“引用”说明',
        after: { delta: 10, balance: 10, reason: '多行原因' },
      }
    );

    const adminToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: adminUser.id, role: 'admin', siteAgentId: 0, sessionVersion: 1 },
      0,
      { expectedRole: 'admin', expectedTotpEnabled: 0, requireActiveStatus: true }
    );
    const csvRes = await ctx.request('/api/admin/audit-logs/csv?target_type=w129_csv_test', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('第一行调账说明');
    expect(csvText).toContain('第三行“引用”说明');

    const exportAuditRows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'audit-logs.export_csv'));
    expect(exportAuditRows).toHaveLength(1);
    expect(JSON.parse(exportAuditRows[0]?.afterJson || '{}')).toEqual({ exported_rows: 1 });
  });
});
