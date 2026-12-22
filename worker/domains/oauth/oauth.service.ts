import type { OAuthProvider, PublicOAuthProviderDto } from '@shared/contracts/oauth.contract';
import { type Env, getRegistrationWelcomeCredit, type TenantContext } from '../../env';
import { hashPassword } from '../../infra/auth-crypto';
import { canonicalizeHttpOrigin } from '../../infra/cloudflare-saas';
import { sha256Hex } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { AppError, Errors } from '../../infra/errors';
import { sanitizeSafeRedirectPath } from '../../infra/http';
import { getClientIp } from '../../infra/security';
import {
  issueReferralCodeIfEnabledForSite,
  resolveReferrerUserIdOnRegister,
} from '../account/affiliate.service';
import {
  createUserRecord,
  findAgentByUserId,
  findUserById,
  findUserBySiteEmail,
  insertLoginAuditLog,
  insertWalletTxRecord,
  isEmailBlacklisted,
  mapAgentRowWithSecret,
  mapAuthUserRow,
} from '../auth/auth.repo';
import { getAuthUser, getUserAgentTier } from '../auth/auth.service';
import { issueAuthSession } from '../auth/auth.session';
import { isIpBlacklistedRepo } from '../risk/risk.repo';
import {
  assertRuntimeOAuthOriginOwned,
  sanitizeOAuthCallbackError,
  verifyAndConsumeOAuthState,
  verifyOAuthCallbackOriginAndConfig,
} from './oauth.domain-guard';
import { buildOAuthAuthorizeUrl, fetchOAuthUserProfile } from './oauth.providers';
import {
  consumeOAuthExchangeTicketAtomicRepo,
  findOAuthIdentityByUnionIdRepo,
  findOAuthIdentityRepo,
  findUserOAuthIdentityByProviderRepo,
  insertOAuthExchangeTicketRepo,
  insertOAuthStateRepo,
  loadOAuthConfigsByOwnerRepo,
  upsertUserOAuthIdentityRepo,
} from './oauth.repo';

export {
  getSiteOAuthConfig,
  listMyOAuthBindings,
  unbindMyOAuthIdentity,
  updateSiteOAuthConfig,
} from './oauth.bindings.service';

const STATE_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 60_000;

function randomHex(prefix: string, bytesLen = 24): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return `${prefix}${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function sanitizeRedirectPath(raw?: string): string {
  return sanitizeSafeRedirectPath(raw, '/');
}

function resolveSiteAgentId(tenant: TenantContext): number {
  return tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
}

function isUserAllowedOnSite(
  user: { id: number; siteAgentId: number | null },
  siteAgentId: number,
  tenant: TenantContext
): boolean {
  if (Number(user.siteAgentId || 0) === siteAgentId) return true;
  return siteAgentId > 0 && tenant.ownerUserId !== null && Number(tenant.ownerUserId) === Number(user.id);
}

async function checkOAuthTargetUserEligibility(
  db: ReturnType<typeof createDb>,
  user: { id: number; role: string; siteAgentId: number | null; status: string | null; email: string },
  siteAgentId: number,
  tenant: TenantContext,
  isBind: boolean
): Promise<string | null> {
  if (user.role === 'admin') {
    return isBind
      ? '管理员账号仅支持密码与两步验证登录，不支持绑定第三方快捷登录'
      : '管理员账号仅支持密码与两步验证登录，不支持第三方快捷登录';
  }
  if (!isUserAllowedOnSite(user, siteAgentId, tenant)) {
    return isBind ? '绑定账号不属于当前站点租户，已安全拦截' : '关联账号不属于当前站点租户，已安全拦截';
  }
  if (user.status && user.status !== 'active') return '该账号已被平台拉黑限制登录';
  if (await isEmailBlacklisted(db, user.email)) {
    return isBind ? '该邮箱已被列入平台黑名单，禁止绑定' : '该邮箱已被列入平台黑名单，禁止登录';
  }
  return null;
}

/** 查询当前站点自身已启用且配置完整的公开 OAuth 登录渠道（主站与分站严格独立隔离，零跨站暴露） */
export async function listPublicOAuthProviders(
  env: Env,
  tenant: TenantContext
): Promise<{ providers: PublicOAuthProviderDto[] }> {
  if (tenant.isSuspended) return { providers: [] };
  const db = createDb(env.DB);
  const ownerAgentId = resolveSiteAgentId(tenant);
  const { credentials } = await loadOAuthConfigsByOwnerRepo(env, db, ownerAgentId);
  const providers: PublicOAuthProviderDto[] = [];
  for (const [provider, creds] of credentials.entries()) {
    if (creds.enabled && creds.clientId && creds.clientSecret) {
      providers.push({ provider, enabled: true });
    }
  }
  return { providers };
}

/** 发起 OAuth 授权跳转（运行时复核 callback_base_url 仍归属本站活跃域名，杜绝域名吊销/过户后授权码泄漏） */
export async function startOAuthAuthorize(
  env: Env,
  req: Request,
  tenant: TenantContext,
  input: { provider: OAuthProvider; mode: 'login' | 'bind'; redirect_path?: string; referral_code?: string }
) {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const db = createDb(env.DB);
  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止发起登录或注册');
  }
  const siteAgentId = resolveSiteAgentId(tenant);
  const { callbackBaseUrl, credentials } = await loadOAuthConfigsByOwnerRepo(env, db, siteAgentId);
  const creds = credentials.get(input.provider);
  if (!creds?.enabled || !creds.clientId || !creds.clientSecret) {
    throw Errors.validation('当前站点尚未启用该第三方登录渠道或未完成密钥配置');
  }

  let bindUserId: number | null = null;
  if (input.mode === 'bind') {
    const authUser = await getAuthUser(req, env, tenant);
    if (!authUser) throw Errors.unauthorized('绑定第三方账号前请先登录');
    if (authUser.role === 'admin') {
      throw Errors.forbidden('管理员账号仅支持密码与两步验证登录，不支持绑定第三方快捷登录');
    }
    bindUserId = authUser.id;
  }

  const reqOrigin = canonicalizeHttpOrigin(req.url);
  await assertRuntimeOAuthOriginOwned(env, db, siteAgentId, reqOrigin);
  const canonicalCallbackBase = callbackBaseUrl ? canonicalizeHttpOrigin(callbackBaseUrl) : '';
  if (canonicalCallbackBase) {
    await assertRuntimeOAuthOriginOwned(env, db, siteAgentId, canonicalCallbackBase);
  }
  const callbackOrigin = canonicalCallbackBase || reqOrigin;
  const redirectUri = `${callbackOrigin}/api/auth/oauth/${input.provider}/callback`;
  const rawState = randomHex('oas_', 20);
  const stateHash = await sha256Hex(rawState);
  const codeVerifier = randomHex('pkce_', 24);

  await insertOAuthStateRepo(db, {
    stateHash,
    provider: input.provider,
    siteAgentId,
    returnOrigin: reqOrigin,
    redirectPath: sanitizeRedirectPath(input.redirect_path),
    mode: input.mode,
    bindUserId,
    codeVerifier,
    referralCode: (input.referral_code || '').trim().toUpperCase().slice(0, 32),
    expiresAt: Date.now() + STATE_TTL_MS,
  });

  const authorizeUrl = await buildOAuthAuthorizeUrl({
    creds,
    redirectUri,
    state: rawState,
    codeVerifier,
  });
  return { ok: true, authorize_url: authorizeUrl };
}

/** 处理第三方 OAuth 取消授权或错误回调：严格校验到达域名、原子销毁在途 State 并安全回跳发起域名 */
export async function handleOAuthCancelCallback(
  env: Env,
  req: Request,
  tenant: TenantContext,
  provider: OAuthProvider,
  rawState: string,
  errorCode?: string,
  errorDescription?: string
): Promise<string> {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const db = createDb(env.DB);
  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止访问授权回调');
  }
  const currentSiteAgentId = resolveSiteAgentId(tenant);
  const { reqOrigin, canonicalCallbackBase } = await verifyOAuthCallbackOriginAndConfig(
    env,
    db,
    req,
    currentSiteAgentId
  );
  let returnOrigin = reqOrigin;
  if (rawState) {
    const { canonicalReturnOrigin } = await verifyAndConsumeOAuthState(env, db, {
      rawState,
      provider,
      siteAgentId: currentSiteAgentId,
      reqOrigin,
      canonicalCallbackBase,
    });
    returnOrigin = canonicalReturnOrigin;
  }
  const target = new URL('/oauth/callback', returnOrigin);
  target.searchParams.set('error', sanitizeOAuthCallbackError(errorCode, errorDescription));
  return target.toString();
}

/** 处理第三方 OAuth 回调：先核验到达域名与回跳归属再原子消费 state，防跨域名误烧 state、并发去重注册并签发短票据 */
export async function handleOAuthCallback(
  env: Env,
  req: Request,
  tenant: TenantContext,
  provider: OAuthProvider,
  code: string,
  rawState: string
): Promise<string> {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const db = createDb(env.DB);
  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止完成登录或注册');
  }
  const currentSiteAgentId = resolveSiteAgentId(tenant);
  const { reqOrigin, canonicalCallbackBase, credentials } = await verifyOAuthCallbackOriginAndConfig(
    env,
    db,
    req,
    currentSiteAgentId
  );
  const { stateRow, canonicalReturnOrigin } = await verifyAndConsumeOAuthState(env, db, {
    rawState,
    provider,
    siteAgentId: currentSiteAgentId,
    reqOrigin,
    canonicalCallbackBase,
  });

  const buildErrorRedirect = async (msg: string): Promise<string> => {
    await assertRuntimeOAuthOriginOwned(env, db, currentSiteAgentId, canonicalReturnOrigin);
    const target = new URL('/oauth/callback', canonicalReturnOrigin);
    target.searchParams.set('error', msg);
    return target.toString();
  };

  try {
    const creds = credentials.get(provider);
    if (!creds?.enabled || !creds.clientId || !creds.clientSecret) {
      return buildErrorRedirect('当前站点已停用该第三方登录渠道');
    }
    const callbackOrigin = canonicalCallbackBase || reqOrigin;
    const redirectUri = `${callbackOrigin}/api/auth/oauth/${provider}/callback`;

    const profile = await fetchOAuthUserProfile({
      creds,
      code,
      redirectUri,
      codeVerifier: stateRow.codeVerifier,
    });

    if (profile.email && (await isEmailBlacklisted(db, profile.email))) {
      return buildErrorRedirect('该邮箱已被列入平台黑名单，禁止登录');
    }

    const siteAgentId = currentSiteAgentId;
    let targetUserId: number;

    if (stateRow.mode === 'bind') {
      if (!stateRow.bindUserId) return buildErrorRedirect('绑定会话无效');
      const bindUser = await findUserById(db, stateRow.bindUserId);
      if (!bindUser) {
        return buildErrorRedirect('关联的会员账号不存在');
      }
      const bindErr = await checkOAuthTargetUserEligibility(db, bindUser, siteAgentId, tenant, true);
      if (bindErr) return buildErrorRedirect(bindErr);
      const existing = await findOAuthIdentityRepo(db, siteAgentId, provider, profile.providerUserId);
      if (existing && existing.userId !== stateRow.bindUserId) {
        return buildErrorRedirect('该第三方账号已被本站其他会员绑定');
      }
      const ownProviderBinding = await findUserOAuthIdentityByProviderRepo(
        db,
        siteAgentId,
        stateRow.bindUserId,
        provider
      );
      if (ownProviderBinding && ownProviderBinding.providerUserId !== profile.providerUserId) {
        return buildErrorRedirect('当前账号已绑定其他同平台第三方身份，请先解绑后再更换');
      }
      if (profile.unionId) {
        const unionConflict = await findOAuthIdentityByUnionIdRepo(
          db,
          siteAgentId,
          provider,
          profile.unionId
        );
        if (unionConflict && unionConflict.userId !== stateRow.bindUserId) {
          return buildErrorRedirect('该第三方关联身份已被本站其他会员绑定');
        }
      }
      const boundUserId = await upsertUserOAuthIdentityRepo(db, {
        siteAgentId,
        userId: stateRow.bindUserId,
        provider,
        providerUserId: profile.providerUserId,
        unionId: profile.unionId,
        email: profile.email,
        nickname: profile.nickname,
        avatarUrl: profile.avatarUrl,
      });
      if (boundUserId === null) {
        if (profile.unionId) {
          const unionRace = await findOAuthIdentityByUnionIdRepo(db, siteAgentId, provider, profile.unionId);
          if (unionRace && unionRace.userId !== stateRow.bindUserId) {
            return buildErrorRedirect('该第三方关联身份已被本站其他会员绑定');
          }
        }
        return buildErrorRedirect('当前账号已绑定其他同平台第三方身份，请先解绑后再更换');
      }
      if (boundUserId !== stateRow.bindUserId) {
        return buildErrorRedirect('该第三方账号已被本站其他会员绑定');
      }
      targetUserId = stateRow.bindUserId;
    } else {
      // 登录/自动注册模式：优先按 providerUserId，其次按微信 unionId，再次按同站点已验证邮箱匹配
      const directIdentity = await findOAuthIdentityRepo(db, siteAgentId, provider, profile.providerUserId);
      const identity =
        directIdentity ??
        (profile.unionId
          ? await findOAuthIdentityByUnionIdRepo(db, siteAgentId, provider, profile.unionId)
          : null);

      if (identity) {
        const user = await findUserById(db, identity.userId);
        if (!user) return buildErrorRedirect('关联的会员账号不存在');
        const userErr = await checkOAuthTargetUserEligibility(db, user, siteAgentId, tenant, false);
        if (userErr) return buildErrorRedirect(userErr);
        if (!directIdentity) {
          const ownProviderBinding = await findUserOAuthIdentityByProviderRepo(
            db,
            siteAgentId,
            user.id,
            provider
          );
          if (ownProviderBinding && ownProviderBinding.providerUserId !== profile.providerUserId) {
            return buildErrorRedirect('关联账号已绑定其他同平台第三方身份，请先解绑后再登录');
          }
        }
        const boundUserId = await upsertUserOAuthIdentityRepo(db, {
          siteAgentId,
          userId: user.id,
          provider,
          providerUserId: profile.providerUserId,
          unionId: profile.unionId,
          email: profile.email,
          nickname: profile.nickname,
          avatarUrl: profile.avatarUrl,
        });
        if (boundUserId === null) {
          return buildErrorRedirect('关联账号已绑定其他同平台第三方身份，请先解绑后再登录');
        }
        if (boundUserId !== user.id) {
          return buildErrorRedirect('该第三方账号已被本站其他会员绑定');
        }
        targetUserId = user.id;
      } else {
        const verifiedEmail = profile.email && profile.emailVerified ? profile.email : '';
        const deterministicEmail =
          verifiedEmail ||
          `${provider}_${(await sha256Hex(`${siteAgentId}:${provider}:${profile.providerUserId}`)).slice(0, 12)}@oauth.local`;
        const matchedUser = await findUserBySiteEmail(db, siteAgentId, deterministicEmail);

        if (matchedUser) {
          const matchedErr = await checkOAuthTargetUserEligibility(
            db,
            matchedUser,
            siteAgentId,
            tenant,
            false
          );
          if (matchedErr) return buildErrorRedirect(matchedErr);
          const boundOnSameProvider = await findUserOAuthIdentityByProviderRepo(
            db,
            siteAgentId,
            matchedUser.id,
            provider
          );
          if (boundOnSameProvider && boundOnSameProvider.providerUserId !== profile.providerUserId) {
            return buildErrorRedirect('该邮箱对应账号已绑定其他同平台第三方身份，请使用原方式登录后管理绑定');
          }
          targetUserId = matchedUser.id;
        } else {
          // 首次登录自动注册新会员（严禁使用未验证邮箱抢注，并发同身份回调撞唯一约束时自动收敛至胜出账号，杜绝幻影双号与双发体验金）
          const welcomeCredit = getRegistrationWelcomeCredit(env);
          const randomPwdHash = await hashPassword(randomHex('oauth_pwd_', 24));
          const referrerId = stateRow.referralCode
            ? await resolveReferrerUserIdOnRegister(db, stateRow.referralCode, siteAgentId, {
                registrantEmail: deterministicEmail,
                clientIp: getClientIp(req, env),
              })
            : null;
          let createdNewUser = false;
          let newUserId = 0;
          try {
            newUserId = await createUserRecord(db, {
              siteAgentId,
              email: deterministicEmail,
              displayName: profile.nickname || 'Member',
              passwordHash: randomPwdHash,
              role: 'user',
              balance: welcomeCredit,
              referredByUserId: referrerId,
            });
            createdNewUser = true;
          } catch (err) {
            const cause = err instanceof Error ? err.cause : undefined;
            const msg = `${err instanceof Error ? err.message : String(err)} ${cause instanceof Error ? cause.message : String(cause ?? '')}`;
            if (!/UNIQUE constraint failed/i.test(msg)) throw err;
            const racedUser = await findUserBySiteEmail(db, siteAgentId, deterministicEmail);
            if (!racedUser) {
              throw Errors.conflict('该邮箱正在注册中，请稍后重试登录');
            }
            const racedErr = await checkOAuthTargetUserEligibility(db, racedUser, siteAgentId, tenant, false);
            if (racedErr) return buildErrorRedirect(racedErr);
            const racedProviderBinding = await findUserOAuthIdentityByProviderRepo(
              db,
              siteAgentId,
              racedUser.id,
              provider
            );
            if (racedProviderBinding && racedProviderBinding.providerUserId !== profile.providerUserId) {
              return buildErrorRedirect(
                '该邮箱对应账号已绑定其他同平台第三方身份，请使用原方式登录后管理绑定'
              );
            }
            newUserId = racedUser.id;
          }
          if (createdNewUser) {
            if (welcomeCredit > 0) {
              await insertWalletTxRecord(db, {
                userId: newUserId,
                type: 'recharge',
                amount: welcomeCredit,
                balanceAfter: welcomeCredit,
                note: '第三方快捷登录注册体验金',
              });
            }
            await issueReferralCodeIfEnabledForSite(db, newUserId, siteAgentId).catch(() => undefined);
          }
          targetUserId = newUserId;
        }

        const boundUserId = await upsertUserOAuthIdentityRepo(db, {
          siteAgentId,
          userId: targetUserId,
          provider,
          providerUserId: profile.providerUserId,
          unionId: profile.unionId,
          email: profile.email,
          nickname: profile.nickname,
          avatarUrl: profile.avatarUrl,
        });
        if (boundUserId === null) {
          if (profile.unionId) {
            const unionRace = await findOAuthIdentityByUnionIdRepo(
              db,
              siteAgentId,
              provider,
              profile.unionId
            );
            if (unionRace && unionRace.userId !== targetUserId) {
              return buildErrorRedirect('该第三方关联身份已被本站其他会员绑定');
            }
          }
          return buildErrorRedirect('该邮箱对应账号已绑定其他同平台第三方身份，请使用原方式登录后管理绑定');
        }
        if (boundUserId !== targetUserId) {
          const winnerUser = await findUserById(db, boundUserId);
          if (
            !winnerUser ||
            (await checkOAuthTargetUserEligibility(db, winnerUser, siteAgentId, tenant, false))
          ) {
            return buildErrorRedirect('关联账号状态异常，请重新发起登录');
          }
          targetUserId = winnerUser.id;
        }
      }
    }

    // 外部 OAuth 交换完成后签发短票据前，二次复核回跳域名与分站活跃归属，阻断外部请求窗口内吊销/过户/停业导致的票据泄漏
    await assertRuntimeOAuthOriginOwned(env, db, siteAgentId, canonicalReturnOrigin);
    const rawTicket = randomHex('aho_', 24);
    await insertOAuthExchangeTicketRepo(db, {
      ticketHash: await sha256Hex(rawTicket),
      siteAgentId,
      userId: targetUserId,
      redirectPath: stateRow.redirectPath,
      action: stateRow.mode,
      provider,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });

    const target = new URL('/oauth/callback', canonicalReturnOrigin);
    target.searchParams.set('ticket', rawTicket);
    return target.toString();
  } catch (err) {
    if (err instanceof AppError && err.status === 403) {
      throw err;
    }
    return buildErrorRedirect(err instanceof Error ? err.message : '第三方授权登录失败');
  }
}

/** 当前主站/分站原子核销一次性 OAuth 票据并签发当前站点独立会话 */
export async function exchangeOAuthTicket(env: Env, req: Request, tenant: TenantContext, rawTicket: string) {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const db = createDb(env.DB);
  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    throw Errors.forbidden('当前网络 IP 已被列入平台安全黑名单，禁止完成登录');
  }
  const currentSiteAgentId = resolveSiteAgentId(tenant);
  await assertRuntimeOAuthOriginOwned(env, db, currentSiteAgentId, canonicalizeHttpOrigin(req.url));
  const ticketHash = await sha256Hex(rawTicket.trim());
  const claimed = await consumeOAuthExchangeTicketAtomicRepo(db, ticketHash, currentSiteAgentId);
  if (!claimed) throw Errors.unauthorized('第三方登录票据无效、已使用或已过期，请重新登录');

  const userRow = await findUserById(db, claimed.userId);
  if (!userRow) throw Errors.unauthorized('对应会员账号不存在');
  if (userRow.role === 'admin') {
    throw Errors.forbidden('管理员账号仅支持密码与两步验证登录，不支持第三方快捷登录');
  }
  if (!isUserAllowedOnSite(userRow, currentSiteAgentId, tenant)) {
    throw Errors.forbidden('该登录票据与当前站点租户不匹配');
  }
  if (userRow.status && userRow.status !== 'active') {
    throw Errors.forbidden('该账号已被平台拉黑限制登录');
  }
  if (await isEmailBlacklisted(db, userRow.email)) {
    throw Errors.forbidden('该邮箱已被列入平台黑名单，禁止登录');
  }

  const [token, agentRow, tier] = await Promise.all([
    issueAuthSession(
      db,
      env,
      {
        id: userRow.id,
        role: userRow.role,
        siteAgentId: userRow.siteAgentId,
        sessionVersion: userRow.sessionVersion,
      },
      currentSiteAgentId
    ),
    findAgentByUserId(db, userRow.id),
    getUserAgentTier(env, userRow.id),
  ]);
  await insertLoginAuditLog(
    db,
    userRow.id,
    getClientIp(req, env),
    (req.headers.get('User-Agent') || '').slice(0, 220)
  ).catch(() => undefined);

  const agentMapped = agentRow?.status === 'active' ? await mapAgentRowWithSecret(env, agentRow) : null;
  return {
    ok: true,
    token,
    action: claimed.action as 'login' | 'bind',
    provider: claimed.provider,
    redirect_path: sanitizeRedirectPath(claimed.redirectPath),
    user: {
      ...mapAuthUserRow(userRow),
      agent: agentMapped,
      agent_tier: tier,
    },
  };
}
