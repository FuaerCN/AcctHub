import { type Env, getRequiredJwtSecret } from '../../env';
import { SESSION_TTL_SECONDS, signToken, verifyToken } from '../../infra/auth-crypto';
import { sha256Hex } from '../../infra/crypto';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import {
  deleteUserSessionByHashRepo,
  findActiveUserSessionRepo,
  type RotateUserSessionGuard,
  rotateUserSessionRepo,
} from './auth.repo';

const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

function getBearerToken(req: Request): string | null {
  const header = req.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token && token.length <= 2048 ? token : null;
}

export async function issueAuthSession(
  db: AppDatabase,
  env: Env,
  account: { id: number; role: string; siteAgentId: number; sessionVersion: number },
  loginSiteAgentId = account.siteAgentId,
  guard?: RotateUserSessionGuard
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + (account.role === 'admin' ? ADMIN_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS);
  const token = await signToken(
    {
      sub: account.id,
      role: account.role,
      site_agent_id: account.siteAgentId,
      login_site_agent_id: loginSiteAgentId,
      jti: crypto.randomUUID(),
    },
    getRequiredJwtSecret(env),
    expiresAt
  );
  const tokenHash = await sha256Hex(token);

  const issued = await rotateUserSessionRepo(db, {
    userId: account.id,
    tokenHash,
    sessionVersion: account.sessionVersion,
    expiresAt,
    now,
    guard,
  });
  if (!issued) {
    throw Errors.conflict('密码已发生变化，请重新登录');
  }
  return token;
}

export async function readAuthSession(req: Request, env: Env) {
  const token = getBearerToken(req);
  if (!token) return null;
  const payload = await verifyToken(token, getRequiredJwtSecret(env));
  if (!payload || typeof payload.sub !== 'number' || typeof payload.jti !== 'string') return null;

  const user = await findActiveUserSessionRepo(
    createDb(env.DB),
    await sha256Hex(token),
    payload.sub,
    Math.floor(Date.now() / 1000)
  );
  if (!user) return null;
  // 管理员角色必须双向一致：会员令牌不可随账号提权，被降级管理员的旧令牌亦立即失效。
  if ((user.role === 'admin') !== (payload.role === 'admin')) return null;
  const loginSiteAgentId =
    typeof payload.login_site_agent_id === 'number' && Number.isInteger(payload.login_site_agent_id)
      ? payload.login_site_agent_id
      : Number(user.siteAgentId || 0);
  return { user, loginSiteAgentId };
}

export async function revokeAuthSession(req: Request, env: Env) {
  const token = getBearerToken(req);
  if (token) {
    await deleteUserSessionByHashRepo(createDb(env.DB), await sha256Hex(token));
  }
  return { ok: true };
}
