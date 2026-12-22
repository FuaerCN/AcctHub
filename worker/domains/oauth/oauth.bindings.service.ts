import type { OAuthProvider } from '@shared/contracts/oauth.contract';
import type { Env, TenantContext } from '../../env';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { findUserById } from '../auth/auth.repo';
import { getAuthUser } from '../auth/auth.service';
import { assertValidOAuthCallbackBaseUrl } from './oauth.domain-guard';
import {
  deleteUserOAuthIdentityRepo,
  findUserOAuthIdentityByProviderRepo,
  listUserOAuthIdentitiesRepo,
  loadOAuthConfigsByOwnerRepo,
  saveOAuthConfigsByOwnerRepo,
} from './oauth.repo';

function resolveSiteAgentId(tenant: TenantContext): number {
  return tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
}

/** 会员中心读取自身在当前站点已绑定的第三方登录列表（严格按 siteAgentId 隔离） */
export async function listMyOAuthBindings(env: Env, req: Request, tenant: TenantContext) {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const user = await getAuthUser(req, env, tenant);
  if (!user) throw Errors.unauthorized('请先登录账号');
  const siteAgentId = resolveSiteAgentId(tenant);
  const rows = await listUserOAuthIdentitiesRepo(createDb(env.DB), user.id, siteAgentId);
  return {
    bindings: rows.map((r) => ({
      provider: r.provider as OAuthProvider,
      nickname: r.nickname,
      email: r.email,
      avatar_url: r.avatarUrl,
      created_at: r.createdAt,
    })),
  };
}

/** 会员中心解绑当前站点的第三方登录（单语句原子计数 CAS 防并发双解绑锁死） */
export async function unbindMyOAuthIdentity(
  env: Env,
  req: Request,
  tenant: TenantContext,
  provider: OAuthProvider
) {
  if (tenant.isSuspended) throw Errors.forbidden('当前代理分站已暂停营业');
  const authUser = await getAuthUser(req, env, tenant);
  if (!authUser) throw Errors.unauthorized('请先登录账号');
  const db = createDb(env.DB);
  const siteAgentId = resolveSiteAgentId(tenant);
  const user = await findUserById(db, authUser.id);
  if (!user) throw Errors.unauthorized('账号不存在');
  const requireRemainingBinding = user.email.endsWith('@oauth.local');
  const deleted = await deleteUserOAuthIdentityRepo(
    db,
    authUser.id,
    siteAgentId,
    provider,
    requireRemainingBinding
  );
  if (deleted.length === 0) {
    if (requireRemainingBinding) {
      const stillBound = await findUserOAuthIdentityByProviderRepo(db, siteAgentId, authUser.id, provider);
      if (stillBound) {
        throw Errors.conflict('当前账号尚未设置独立邮箱密码，无法解绑最后一个第三方登录方式');
      }
    }
    throw Errors.notFound('未找到该第三方绑定记录');
  }
  return { ok: true };
}

/** 读取指定站点租户的 OAuth 配置（主站 ownerAgentId = 0；分站 ownerAgentId = agent.id） */
export async function getSiteOAuthConfig(env: Env, ownerAgentId: number) {
  const db = createDb(env.DB);
  const { callbackBaseUrl, adminView } = await loadOAuthConfigsByOwnerRepo(env, db, ownerAgentId);
  return { callback_base_url: callbackBaseUrl, providers: adminView };
}

/** 保存指定站点租户的 OAuth 配置（强校验 callback_base_url 租户归属，防跨站授权码劫持） */
export async function updateSiteOAuthConfig(
  env: Env,
  ownerAgentId: number,
  input: Parameters<typeof saveOAuthConfigsByOwnerRepo>[3]
) {
  const db = createDb(env.DB);
  if (input.callback_base_url !== undefined) {
    await assertValidOAuthCallbackBaseUrl(env, db, ownerAgentId, input.callback_base_url);
  }
  await saveOAuthConfigsByOwnerRepo(env, db, ownerAgentId, input);
  bumpEdgeCacheVersion({ scope: 'bootstrap', tenantAgentId: ownerAgentId });
  return getSiteOAuthConfig(env, ownerAgentId);
}
