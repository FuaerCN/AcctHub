import type { Env, TenantContext } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';
import { hashPassword, verifyPassword } from '../../infra/auth-crypto';
import { randomUniformInt, sha256Hex, timingSafeEqual } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { sendSiteEmail } from '../../infra/mail';
import { buildPasswordResetEmailTemplate } from '../../infra/mail.templates';
import { getClientIp } from '../../infra/security';
import { assertDemoAccountMutable } from '../../middleware/demo-guard.middleware';
import { resolveSiteBrandName } from '../payment/payment.order.repo';
import { isIpBlacklistedRepo } from '../risk/risk.repo';
import { assertAdminLogin2FaIfEnabled } from './admin-2fa.service';
import {
  claimPasswordResetVerifyAttemptRepo,
  consumePasswordResetCodeAtomicRepo,
  findLatestActivePasswordResetCodeRepo,
  findUserById,
  findUserBySiteEmail,
  hasRecentPasswordResetRequestRepo,
  insertPasswordResetCodeRepo,
  isEmailBlacklisted,
  rotateOwnPasswordAndSessionsRepo,
  updatePasswordAndRevokeSessionsRepo,
} from './auth.repo';
import { getAuthUser } from './auth.service';
import { issueAuthSession } from './auth.session';

const PASSWORD_RESET_RESPONSE_MESSAGE =
  '如果该邮箱已注册，我们已向其发送 6 位安全验证码，请查收邮件（10 分钟内有效）';

function generateSixDigitCode(): string {
  return String(100000 + randomUniformInt(900_000));
}

function formatSqlUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** 请求忘记密码 6 位一次性邮箱验证码（10 分钟有效，统一响应防账号枚举） */
export async function requestPasswordReset(env: Env, req: Request, tenant: TenantContext, rawEmail: string) {
  const db = createDb(env.DB);
  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止发起密码重置');
  }
  const email = rawEmail.trim().toLowerCase();
  assertDemoAccountMutable(env, email);
  const siteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;

  const user = await findUserBySiteEmail(db, siteAgentId, email);
  if (
    !user ||
    (user.status && user.status !== 'active') ||
    (user.role !== 'admin' && (await isEmailBlacklisted(db, email)))
  ) {
    return { ok: true, message: PASSWORD_RESET_RESPONSE_MESSAGE };
  }

  // 防止 60 秒内重复刷发送验证码
  if (await hasRecentPasswordResetRequestRepo(db, siteAgentId, email)) {
    throw Errors.rateLimited('验证码发送过于频繁，请 60 秒后再试', 60);
  }

  const code = generateSixDigitCode();
  const codeHash = await sha256Hex(`pwd-reset:${siteAgentId}:${email}:${code}`);
  const expiresAt = formatSqlUtc(Date.now() + 10 * 60 * 1000);
  await insertPasswordResetCodeRepo(db, {
    siteAgentId,
    userId: user.id,
    email,
    codeHash,
    expiresAt,
  });

  const brandName = await resolveSiteBrandName(db, siteAgentId);
  const tpl = buildPasswordResetEmailTemplate({ brandName, code });
  // 严格白牌反溯源隔离：分站仅使用分站自身独立发信通道，不会静默回退至主站发信域名暴露上游平台身份
  await sendSiteEmail(env, siteAgentId, {
    to: email,
    subject: tpl.subject,
    html: tpl.html,
    text: tpl.text,
    scene: 'password_reset',
  });

  return { ok: true, message: PASSWORD_RESET_RESPONSE_MESSAGE };
}

/** 校验 6 位验证码并重置密码（防暴破 ≤ 5 次尝试 + 重置后立即吊销全部旧会话） */
export async function confirmPasswordReset(
  env: Env,
  tenant: TenantContext,
  input: { email: string; code: string; new_password: string; totp_code?: string },
  req?: Request
) {
  const db = createDb(env.DB);
  if (req && (await isIpBlacklistedRepo(db, getClientIp(req, env)))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止执行密码重置');
  }
  const email = input.email.trim().toLowerCase();
  assertDemoAccountMutable(env, email);
  const siteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;

  const user = await findUserBySiteEmail(db, siteAgentId, email);
  if (user) {
    if (user.status === 'blacklisted' || (user.role !== 'admin' && (await isEmailBlacklisted(db, email)))) {
      throw Errors.forbidden('该账号已被列入平台黑名单，禁止重置密码');
    }
    if (user.status && user.status !== 'active') {
      throw Errors.forbidden('该账号已被限制访问，禁止重置密码');
    }
  }

  const rec = await findLatestActivePasswordResetCodeRepo(db, siteAgentId, email);
  if (!rec) throw Errors.validation('验证码不存在或已过期，请重新获取');

  // 原子抢占验证额度（<= 5 次），阻断高并发竞态下的 6 位重置码暴力枚举
  const attemptAllowed = await claimPasswordResetVerifyAttemptRepo(db, rec.id, 5);
  if (!attemptAllowed) {
    throw Errors.rateLimited('验证码错误次数过多已失效，请重新获取新的验证码', 60);
  }

  const expectedHash = await sha256Hex(`pwd-reset:${siteAgentId}:${email}:${input.code.trim()}`);
  if (!timingSafeEqual(expectedHash, rec.codeHash)) {
    throw Errors.validation('验证码不正确，请核对后重试');
  }

  if (!user) throw Errors.notFound('会员账号不存在');

  const latestUser = (await findUserById(db, user.id)) ?? user;
  if (
    latestUser.status === 'blacklisted' ||
    (latestUser.role !== 'admin' && (await isEmailBlacklisted(db, email)))
  ) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止重置密码');
  }
  if (latestUser.status && latestUser.status !== 'active') {
    throw Errors.forbidden('该账号已被限制访问，禁止重置密码');
  }

  // 已开启 2FA 的管理员找回密码必须同步通过实时 TOTP 校验，封堵仅劫持邮箱绕过两步验证改密及绑定码重放
  await assertAdminLogin2FaIfEnabled(env, latestUser, input.totp_code, { rejectEnableStep: true });

  const consumed = await consumePasswordResetCodeAtomicRepo(db, rec.id, 5);
  if (!consumed) throw Errors.validation('该验证码已被使用，请重新获取');

  const newHash = await hashPassword(input.new_password);
  const expectedTotpEnabled = latestUser.role === 'admin' ? Number(latestUser.totpEnabled || 0) : undefined;
  const rotated = await updatePasswordAndRevokeSessionsRepo(
    db,
    latestUser.id,
    newHash,
    undefined,
    undefined,
    false,
    true,
    expectedTotpEnabled
  );
  if (!rotated) {
    const afterRace = await findUserById(db, latestUser.id);
    if (afterRace?.status && afterRace.status !== 'active') {
      throw Errors.forbidden('该账号已被限制访问，禁止重置密码');
    }
    throw Errors.conflict('密码已发生变化，请重新登录');
  }

  if (latestUser.role === 'admin') {
    await recordAdminAudit(
      db,
      {
        actorUserId: latestUser.id,
        actorEmail: latestUser.email,
        actorRole: latestUser.role,
        ip: req ? getClientIp(req, env) : '',
        userAgent: req?.headers.get('User-Agent') || '',
      },
      {
        action: 'admin.change_password',
        targetType: 'user',
        targetId: latestUser.id,
        summary: `管理员 ${latestUser.email} 通过邮箱验证码与 2FA 重置密码并吊销全部旧会话`,
        after: {
          sessions_revoked: true,
          totp_verified: Number(latestUser.totpEnabled || 0) === 1,
          via: 'password_reset',
        },
      }
    );
  }

  return { ok: true, message: '密码重置成功，请使用新密码重新登录' };
}

/** 会员个人中心自主修改密码（校验旧密码 + 管理员 2FA 强校验 + 更新哈希 + 吊销旧会话并签发新会话） */
export async function changeOwnPassword(
  env: Env,
  req: Request,
  tenant: TenantContext,
  input: { current_password: string; new_password: string; totp_code?: string }
) {
  const authUser = await getAuthUser(req, env, tenant);
  if (!authUser) throw Errors.unauthorized('请先登录后再修改密码');
  assertDemoAccountMutable(env, authUser.email);

  const db = createDb(env.DB);
  const user = await findUserById(db, authUser.id);
  if (!user) throw Errors.unauthorized('账号不存在');
  if (user.status && user.status !== 'active') {
    throw Errors.forbidden('该账号已被限制访问，禁止修改密码');
  }

  const valid = await verifyPassword(input.current_password, user.passwordHash);
  if (!valid) throw Errors.validation('当前密码输入不正确');

  // 已开启 2FA 的管理员自主改密必须同步校验实时 TOTP，防止会话被盗后绕过 2FA 改密及绑定码重放
  await assertAdminLogin2FaIfEnabled(env, user, input.totp_code, { rejectEnableStep: true });

  const newHash = await hashPassword(input.new_password);
  const expectedTotpEnabled = user.role === 'admin' ? Number(user.totpEnabled || 0) : undefined;
  const nextSessionVersion = await rotateOwnPasswordAndSessionsRepo(
    db,
    user.id,
    newHash,
    user.passwordHash,
    expectedTotpEnabled
  );
  if (nextSessionVersion === null) {
    const latest = await findUserById(db, user.id);
    if (latest?.status && latest.status !== 'active') {
      throw Errors.forbidden('该账号已被限制访问，禁止修改密码');
    }
    throw Errors.conflict('密码已发生变化，请重新登录');
  }

  if (user.role === 'admin') {
    await recordAdminAudit(
      db,
      {
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        ip: getClientIp(req, env),
        userAgent: req.headers.get('User-Agent') || '',
      },
      {
        action: 'admin.change_password',
        targetType: 'user',
        targetId: user.id,
        summary: `管理员 ${user.email} 自主修改登录密码并吊销全部旧会话`,
        after: {
          sessions_revoked: true,
          totp_verified: Number(user.totpEnabled || 0) === 1,
          via: 'auth_change',
        },
      }
    );
  }

  const loginSiteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const token = await issueAuthSession(
    db,
    env,
    {
      id: user.id,
      role: user.role,
      siteAgentId: user.siteAgentId,
      sessionVersion: nextSessionVersion,
    },
    loginSiteAgentId
  );
  return { ok: true, token, message: '密码修改成功，旧设备已安全下线' };
}

/** 总控管理员代重置指定会员密码并立即吊销全部旧会话 */
export async function adminResetMemberPassword(
  env: Env,
  actor: AuditActorContext,
  userId: number,
  newPassword: string
) {
  const db = createDb(env.DB);
  const user = await findUserById(db, userId);
  if (!user) throw Errors.notFound('会员账号不存在');
  if (user.role === 'admin' || user.id === actor.actorUserId) {
    throw Errors.forbidden('不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码');
  }

  const newHash = await hashPassword(newPassword);
  const rotated = await updatePasswordAndRevokeSessionsRepo(db, user.id, newHash, undefined, undefined, true);
  if (!rotated) {
    throw Errors.forbidden('不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码');
  }

  await recordAdminAudit(db, actor, {
    action: 'member.reset_password',
    targetType: 'user',
    targetId: user.id,
    summary: `总控代重置会员 ${user.email} 登录密码并吊销全部旧会话`,
    after: { sessions_revoked: true },
  });

  return { ok: true };
}
