import type { Env } from '../../env';
import { decryptSecret, encryptSecret, sha256Hex } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { AppError, Errors } from '../../infra/errors';
import {
  buildTotpOtpAuthUri,
  generateTotpSecretBase32,
  isValidTotpSecretBase32,
  verifyTotpCodeWithStep,
} from '../../infra/totp';
import {
  claimTotpStepIfFreshRepo,
  clearAdminTotpFailuresRepo,
  disableAdminTotpRepo,
  enableAdminTotpRepo,
  findAdminTotpStateByUserIdRepo,
  getAdminTotpEnableStepRepo,
  getAdminTotpLockRemainingSecRepo,
  recordAdminTotpFailureRepo,
} from './auth.repo';

function extractBearerToken(req?: Request): string | null {
  const header = req?.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token && token.length <= 2048 ? token : null;
}

/** 查询当前管理员 2FA 开启状态 */
export async function getAdmin2FaStatus(env: Env, userId: number) {
  const row = await findAdminTotpStateByUserIdRepo(createDb(env.DB), userId);
  if (row?.role !== 'admin') throw Errors.notFound('管理员账号不存在');
  return { enabled: Number(row.totpEnabled || 0) === 1, email: row.email };
}

/** 生成新的 TOTP 密钥与 otpauth:// 绑定链接（已启用时禁止无验证覆盖密钥） */
export async function setupAdmin2Fa(env: Env, userId: number) {
  const db = createDb(env.DB);
  const row = await findAdminTotpStateByUserIdRepo(db, userId);
  if (row?.role !== 'admin') throw Errors.notFound('管理员账号不存在');
  if (row.status && row.status !== 'active') {
    throw Errors.forbidden('该账号已被限制访问，禁止变更两步验证');
  }
  if (Number(row.totpEnabled || 0) === 1) {
    throw Errors.conflict('已开启两步验证，请先验证并关闭当前 2FA 后再重新绑定');
  }
  const lockedSec = await getAdminTotpLockRemainingSecRepo(db, userId);
  if (lockedSec > 0) {
    throw Errors.rateLimited(`两步验证错误次数过多，账号保护锁定中，请 ${lockedSec} 秒后再试`, lockedSec);
  }
  const secret = generateTotpSecretBase32();
  const otpauthUrl = buildTotpOtpAuthUri({
    issuer: 'AcctHub Admin',
    accountEmail: row.email,
    secretBase32: secret,
  });
  return {
    secret,
    otpauth_url: otpauthUrl,
    already_enabled: false,
  };
}

/** 验证 6 位动态验证码无误后正式加密保存密钥并开启管理员 2FA，同时清理除当前令牌外的旧会话 */
export async function enableAdmin2Fa(
  env: Env,
  userId: number,
  input: { secret: string; code: string },
  req?: Request
) {
  const db = createDb(env.DB);
  const row = await findAdminTotpStateByUserIdRepo(db, userId);
  if (row?.role !== 'admin') throw Errors.notFound('管理员账号不存在');
  if (row.status && row.status !== 'active') {
    throw Errors.forbidden('该账号已被限制访问，禁止变更两步验证');
  }
  if (Number(row.totpEnabled || 0) === 1) {
    throw Errors.conflict('已开启两步验证，请先验证并关闭当前 2FA 后再重新绑定');
  }
  const lockedSec = await getAdminTotpLockRemainingSecRepo(db, userId);
  if (lockedSec > 0) {
    throw Errors.rateLimited(`两步验证错误次数过多，账号保护锁定中，请 ${lockedSec} 秒后再试`, lockedSec);
  }
  const normalizedSecret = input.secret
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (!isValidTotpSecretBase32(normalizedSecret)) {
    throw Errors.validation('TOTP 密钥格式非法或熵长度不足，请重新生成绑定密钥');
  }
  const check = await verifyTotpCodeWithStep(normalizedSecret, input.code);
  if (!check.valid || check.step === null) {
    const fail = await recordAdminTotpFailureRepo(db, userId);
    if (fail.lockedSec > 0) {
      throw Errors.rateLimited(`两步验证连续错误已达上限，已临时锁定 ${fail.lockedSec} 秒`, fail.lockedSec);
    }
    throw Errors.validation('动态验证码不正确，请核对验证器时间与 6 位数字后重试');
  }
  const currentBearer = extractBearerToken(req);
  const preserveTokenHash = currentBearer ? await sha256Hex(currentBearer) : null;
  const enc = await encryptSecret(env, normalizedSecret, `admin-totp:${userId}`);
  const enabled = await enableAdminTotpRepo(db, userId, enc, check.step, preserveTokenHash);
  if (!enabled) {
    throw Errors.conflict('已开启两步验证，请勿重复覆盖');
  }
  return { ok: true, enabled: true };
}

/** 验证当前未使用的新鲜 6 位动态码后原子关闭管理员 2FA，并清理除当前令牌外的旧会话与在途重置码 */
export async function disableAdmin2Fa(env: Env, userId: number, input: { code: string }, req?: Request) {
  const db = createDb(env.DB);
  const row = await findAdminTotpStateByUserIdRepo(db, userId);
  if (row?.role !== 'admin' || Number(row.totpEnabled || 0) !== 1 || !row.totpSecretEnc) {
    throw Errors.validation('当前管理员账号尚未开启 2FA 两步验证');
  }
  if (row.status && row.status !== 'active') {
    throw Errors.forbidden('该账号已被限制访问，禁止变更两步验证');
  }
  const lockedSec = await getAdminTotpLockRemainingSecRepo(db, userId);
  if (lockedSec > 0) {
    throw Errors.rateLimited(`两步验证错误次数过多，账号保护锁定中，请 ${lockedSec} 秒后再试`, lockedSec);
  }

  const secret = await decryptSecret(env, row.totpSecretEnc, `admin-totp:${userId}`);
  const check = await verifyTotpCodeWithStep(secret, input.code);
  if (!check.valid || check.step === null) {
    const fail = await recordAdminTotpFailureRepo(db, userId);
    if (fail.lockedSec > 0) {
      throw Errors.rateLimited(`两步验证连续错误已达上限，已临时锁定 ${fail.lockedSec} 秒`, fail.lockedSec);
    }
    throw Errors.validation('当前动态验证码不正确，无法关闭 2FA');
  }

  const enableStep = await getAdminTotpEnableStepRepo(db, userId);
  if (enableStep !== null && check.step <= enableStep) {
    throw Errors.unauthorized('不可重放开启两步验证时使用的同一周期验证码，请等待下一个 30 秒周期后再关闭');
  }

  const fresh = await claimTotpStepIfFreshRepo(db, userId, check.step);
  if (!fresh) {
    throw Errors.unauthorized('该两步动态验证码已使用，请等待下一个 30 秒周期生成新验证码后再关闭 2FA');
  }
  const currentBearer = extractBearerToken(req);
  const preserveTokenHash = currentBearer ? await sha256Hex(currentBearer) : null;
  const disabled = await disableAdminTotpRepo(db, userId, preserveTokenHash);
  if (!disabled) {
    throw Errors.conflict('2FA 状态已变更，请刷新后重试');
  }
  return { ok: true, enabled: false };
}

/** 登录或敏感找回时校验管理员 2FA（含账户级连续错码锁定与单调时间步长防重放） */
export async function assertAdminLogin2FaIfEnabled(
  env: Env,
  userRow: { id: number; role: string; totpEnabled: number; totpSecretEnc: string },
  totpCode?: string,
  options?: { rejectEnableStep?: boolean }
): Promise<void> {
  if (userRow.role !== 'admin' || Number(userRow.totpEnabled || 0) !== 1 || !userRow.totpSecretEnc) {
    return;
  }
  const db = createDb(env.DB);
  const lockedSec = await getAdminTotpLockRemainingSecRepo(db, userRow.id);
  if (lockedSec > 0) {
    throw Errors.rateLimited(`两步验证错误次数过多，账号保护锁定中，请 ${lockedSec} 秒后再试`, lockedSec);
  }

  const clean = (totpCode || '').trim();
  if (!clean) {
    throw new AppError('TOTP_REQUIRED', '该管理员账号已开启两步验证，请输入 6 位动态验证码', {
      status: 401,
      details: { requires_2fa: true },
    });
  }
  const secret = await decryptSecret(env, userRow.totpSecretEnc, `admin-totp:${userRow.id}`);
  const check = await verifyTotpCodeWithStep(secret, clean);
  if (!check.valid || check.step === null) {
    const fail = await recordAdminTotpFailureRepo(db, userRow.id);
    if (fail.lockedSec > 0) {
      throw Errors.rateLimited(`两步验证连续错误已达上限，已临时锁定 ${fail.lockedSec} 秒`, fail.lockedSec);
    }
    throw Errors.unauthorized('两步动态验证码不正确，请重新输入');
  }
  if (options?.rejectEnableStep) {
    const enableStep = await getAdminTotpEnableStepRepo(db, userRow.id);
    if (enableStep !== null && check.step <= enableStep) {
      throw Errors.unauthorized('不可重放开启两步验证时使用的同一周期验证码，请等待下一个 30 秒周期后重试');
    }
  }
  const fresh = await claimTotpStepIfFreshRepo(db, userRow.id, check.step);
  if (!fresh) {
    throw Errors.unauthorized('该两步动态验证码已使用，请等待下一个 30 秒周期生成新验证码');
  }
  await clearAdminTotpFailuresRepo(db, userRow.id);
}
