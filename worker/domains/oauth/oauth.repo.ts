import { OAUTH_PROVIDERS, type OAuthProvider } from '@shared/contracts/oauth.contract';
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import {
  oauthAuthStates,
  oauthExchangeTickets,
  tenantSettings,
  userOauthIdentities,
} from '../../db/schema/index';
import type { Env } from '../../env';
import { canonicalizeHttpOrigin } from '../../infra/cloudflare-saas';
import { decryptSecret, encryptSecret, maskSecret } from '../../infra/crypto';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import type { OAuthProviderCredentials } from './oauth.providers';

const CALLBACK_BASE_KEY = 'oauth_callback_base_url';
const providerSettingKey = (p: OAuthProvider) => `oauth_provider_${p}`;

interface StoredOAuthProviderRecord {
  enabled: boolean;
  client_id: string;
  client_secret_enc: string;
}

/** 按站点租户读取 OAuth 独立配置（ownerAgentId = 0 为主站，> 0 为对应分站，不会跨站继承回退） */
export async function loadOAuthConfigsByOwnerRepo(env: Env, db: AppDatabase, ownerAgentId: number) {
  const keys = [CALLBACK_BASE_KEY, ...OAUTH_PROVIDERS.map(providerSettingKey)];
  const rows = await db
    .select({ key: tenantSettings.key, value: tenantSettings.value })
    .from(tenantSettings)
    .where(and(eq(tenantSettings.ownerAgentId, ownerAgentId), inArray(tenantSettings.key, keys)));
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const callbackBaseUrl = (map.get(CALLBACK_BASE_KEY) || '').trim().replace(/\/+$/, '');

  const credentials = new Map<OAuthProvider, OAuthProviderCredentials>();
  const adminView = await Promise.all(
    OAUTH_PROVIDERS.map(async (provider) => {
      const raw = safeJsonParse<Partial<StoredOAuthProviderRecord>>(
        map.get(providerSettingKey(provider)) || '{}',
        {}
      );
      const clientId = String(raw.client_id || '').trim();
      const enc = String(raw.client_secret_enc || '').trim();
      const secret = enc ? await decryptSecret(env, enc).catch(() => '') : '';
      const enabled = Boolean(raw.enabled);
      credentials.set(provider, { provider, enabled, clientId, clientSecret: secret });
      return {
        provider,
        enabled,
        client_id: clientId,
        has_secret: Boolean(secret),
        secret_masked: maskSecret(secret),
        callback_path: `/api/auth/oauth/${provider}/callback`,
      };
    })
  );

  return { callbackBaseUrl, credentials, adminView };
}

/** 按站点租户保存 OAuth 独立配置（Client Secret 严格 AES-GCM 加密存库） */
export async function saveOAuthConfigsByOwnerRepo(
  env: Env,
  db: AppDatabase,
  ownerAgentId: number,
  input: {
    callback_base_url?: string;
    providers: Partial<
      Record<
        OAuthProvider,
        { enabled: boolean; client_id?: string; client_secret?: string; clear_secret?: boolean }
      >
    >;
  }
) {
  const prev = await loadOAuthConfigsByOwnerRepo(env, db, ownerAgentId);
  const rawBase = (input.callback_base_url ?? prev.callbackBaseUrl).trim().replace(/\/+$/, '');
  let cleanBase = '';
  if (rawBase) {
    let parsed: URL;
    try {
      parsed = new URL(rawBase);
    } catch {
      throw Errors.validation('OAuth 回调基础域名格式无效，请填写如 https://example.com 的站点地址');
    }
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      parsed.origin !== rawBase
    ) {
      throw Errors.validation('OAuth 回调基础域名仅支持纯 http(s):// Origin（不含路径、查询参数或凭据）');
    }
    cleanBase = canonicalizeHttpOrigin(parsed.origin);
  }
  await db
    .insert(tenantSettings)
    .values({ ownerAgentId, key: CALLBACK_BASE_KEY, value: cleanBase })
    .onConflictDoUpdate({
      target: [tenantSettings.ownerAgentId, tenantSettings.key],
      set: { value: cleanBase },
    });

  for (const provider of OAUTH_PROVIDERS) {
    const patch = input.providers[provider];
    if (!patch) continue;
    const oldCreds = prev.credentials.get(provider);
    let nextSecretEnc = '';
    if (patch.clear_secret) {
      nextSecretEnc = '';
    } else if (patch.client_secret?.trim()) {
      nextSecretEnc = await encryptSecret(env, patch.client_secret.trim());
    } else if (oldCreds?.clientSecret) {
      nextSecretEnc = await encryptSecret(env, oldCreds.clientSecret);
    }

    const stored: StoredOAuthProviderRecord = {
      enabled: Boolean(patch.enabled),
      client_id: (patch.client_id !== undefined ? patch.client_id : oldCreds?.clientId || '').trim(),
      client_secret_enc: nextSecretEnc,
    };
    const key = providerSettingKey(provider);
    const value = JSON.stringify(stored);
    await db
      .insert(tenantSettings)
      .values({ ownerAgentId, key, value })
      .onConflictDoUpdate({
        target: [tenantSettings.ownerAgentId, tenantSettings.key],
        set: { value },
      });
  }
}

export async function insertOAuthStateRepo(db: AppDatabase, row: typeof oauthAuthStates.$inferInsert) {
  await db.insert(oauthAuthStates).values(row);
}

/** 只读预检同租户未消费且未过期的 OAuth State（在核验回调到达域名与回跳归属通过前不会提前烧毁 State） */
export async function findActiveOAuthStateRepo(
  db: AppDatabase,
  stateHash: string,
  provider: OAuthProvider,
  siteAgentId: number
) {
  const nowMs = Date.now();
  const rows = await db
    .select()
    .from(oauthAuthStates)
    .where(
      and(
        eq(oauthAuthStates.stateHash, stateHash),
        eq(oauthAuthStates.provider, provider),
        eq(oauthAuthStates.siteAgentId, siteAgentId),
        isNull(oauthAuthStates.usedAt),
        gt(oauthAuthStates.expiresAt, nowMs)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** CAS 原子消费 OAuth State（严格校验同租户 siteAgentId，防 CSRF、重放与跨站混用） */
export async function consumeOAuthStateAtomicRepo(
  db: AppDatabase,
  stateHash: string,
  provider: OAuthProvider,
  siteAgentId: number
) {
  const nowMs = Date.now();
  const rows = await db
    .update(oauthAuthStates)
    .set({ usedAt: nowMs })
    .where(
      and(
        eq(oauthAuthStates.stateHash, stateHash),
        eq(oauthAuthStates.provider, provider),
        eq(oauthAuthStates.siteAgentId, siteAgentId),
        isNull(oauthAuthStates.usedAt),
        gt(oauthAuthStates.expiresAt, nowMs)
      )
    )
    .returning();
  // 顺手清理 10 分钟前的过期 State
  await db
    .delete(oauthAuthStates)
    .where(lt(oauthAuthStates.expiresAt, nowMs - 600_000))
    .catch(() => undefined);
  return rows[0] ?? null;
}

export async function insertOAuthExchangeTicketRepo(
  db: AppDatabase,
  row: typeof oauthExchangeTickets.$inferInsert
) {
  await db.insert(oauthExchangeTickets).values(row);
}

/** CAS 原子消费 60 秒一次性 OAuth 登录交换票据（严格绑定当前站点） */
export async function consumeOAuthExchangeTicketAtomicRepo(
  db: AppDatabase,
  ticketHash: string,
  siteAgentId: number
) {
  const nowMs = Date.now();
  const rows = await db
    .update(oauthExchangeTickets)
    .set({ usedAt: nowMs })
    .where(
      and(
        eq(oauthExchangeTickets.ticketHash, ticketHash),
        eq(oauthExchangeTickets.siteAgentId, siteAgentId),
        isNull(oauthExchangeTickets.usedAt),
        gt(oauthExchangeTickets.expiresAt, nowMs)
      )
    )
    .returning();
  await db
    .delete(oauthExchangeTickets)
    .where(lt(oauthExchangeTickets.expiresAt, nowMs - 300_000))
    .catch(() => undefined);
  return rows[0] ?? null;
}

export async function findOAuthIdentityRepo(
  db: AppDatabase,
  siteAgentId: number,
  provider: OAuthProvider,
  providerUserId: string
) {
  const rows = await db
    .select()
    .from(userOauthIdentities)
    .where(
      and(
        eq(userOauthIdentities.siteAgentId, siteAgentId),
        eq(userOauthIdentities.provider, provider),
        eq(userOauthIdentities.providerUserId, providerUserId)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

function resolveUnionIdProviderFamily(provider: OAuthProvider): OAuthProvider[] {
  if (provider === 'wechat_open' || provider === 'wechat_mp') return ['wechat_open', 'wechat_mp'];
  if (provider === 'qq') return ['qq'];
  return [];
}

/** 按同生态命名空间检索 union_id（微信双端 wechat_open/wechat_mp 互通，QQ 仅限 qq，严禁跨生态误匹配） */
export async function findOAuthIdentityByUnionIdRepo(
  db: AppDatabase,
  siteAgentId: number,
  provider: OAuthProvider,
  unionId: string
) {
  if (!unionId) return null;
  const family = resolveUnionIdProviderFamily(provider);
  if (family.length === 0) return null;
  const rows = await db
    .select()
    .from(userOauthIdentities)
    .where(
      and(
        eq(userOauthIdentities.siteAgentId, siteAgentId),
        inArray(userOauthIdentities.provider, family),
        eq(userOauthIdentities.unionId, unionId)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function listUserOAuthIdentitiesRepo(db: AppDatabase, userId: number, siteAgentId: number) {
  return db
    .select()
    .from(userOauthIdentities)
    .where(and(eq(userOauthIdentities.userId, userId), eq(userOauthIdentities.siteAgentId, siteAgentId)));
}

/** 查询会员在当前站点指定第三方平台下已绑定的身份记录（防同平台重复绑号与同邮箱异号静默挂接） */
export async function findUserOAuthIdentityByProviderRepo(
  db: AppDatabase,
  siteAgentId: number,
  userId: number,
  provider: OAuthProvider
) {
  const rows = await db
    .select()
    .from(userOauthIdentities)
    .where(
      and(
        eq(userOauthIdentities.siteAgentId, siteAgentId),
        eq(userOauthIdentities.userId, userId),
        eq(userOauthIdentities.provider, provider)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * 幂等写入或更新站点级第三方绑定身份，并返回数据库中该 (siteAgentId, provider, providerUserId) 实际绑定的 userId：
 * - ON CONFLICT 仅在 user_id 一致时刷新资料，不会跨账号静默夺取已绑定身份。
 */
export async function upsertUserOAuthIdentityRepo(
  db: AppDatabase,
  input: typeof userOauthIdentities.$inferInsert
): Promise<number | null> {
  const siteAgentId = Number(input.siteAgentId || 0);
  const unionId = (input.unionId ?? '').trim();
  const email = input.email ?? '';
  const nickname = input.nickname ?? '';
  const avatarUrl = input.avatarUrl ?? '';
  const unionFamily = unionId ? resolveUnionIdProviderFamily(input.provider as OAuthProvider) : [];
  const unionConflictGuard =
    unionFamily.length > 0
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM ${userOauthIdentities}
          WHERE ${userOauthIdentities.siteAgentId} = ${siteAgentId}
            AND ${inArray(userOauthIdentities.provider, unionFamily)}
            AND ${userOauthIdentities.unionId} = ${unionId}
            AND ${userOauthIdentities.userId} != ${input.userId}
        )`
      : sql``;
  await db.run(sql`
    INSERT INTO ${userOauthIdentities} (
      site_agent_id, user_id, provider, provider_user_id, union_id, email, nickname, avatar_url
    )
    SELECT ${siteAgentId}, ${input.userId}, ${input.provider}, ${input.providerUserId}, ${unionId}, ${email}, ${nickname}, ${avatarUrl}
    WHERE NOT EXISTS (
      SELECT 1 FROM ${userOauthIdentities}
      WHERE ${userOauthIdentities.siteAgentId} = ${siteAgentId}
        AND ${userOauthIdentities.userId} = ${input.userId}
        AND ${userOauthIdentities.provider} = ${input.provider}
        AND ${userOauthIdentities.providerUserId} != ${input.providerUserId}
    )
    ${unionConflictGuard}
    ON CONFLICT (site_agent_id, provider, provider_user_id) DO UPDATE SET
      union_id = excluded.union_id,
      email = excluded.email,
      nickname = excluded.nickname,
      avatar_url = excluded.avatar_url
    WHERE ${userOauthIdentities.userId} = excluded.user_id
  `);
  const actual = await findOAuthIdentityRepo(
    db,
    siteAgentId,
    input.provider as OAuthProvider,
    input.providerUserId
  );
  return actual?.userId ?? null;
}

/**
 * 原子解绑指定第三方登录身份：
 * 当 requireRemainingBinding 为 true（如尚未设置独立邮箱密码的 @oauth.local 账号）时，
 * 在单条 SQLite DELETE WHERE 条件内联计数校验，杜绝并发双解绑导致账号无法登录。
 */
export async function deleteUserOAuthIdentityRepo(
  db: AppDatabase,
  userId: number,
  siteAgentId: number,
  provider: OAuthProvider,
  requireRemainingBinding = false
) {
  const baseCond = and(
    eq(userOauthIdentities.userId, userId),
    eq(userOauthIdentities.siteAgentId, siteAgentId),
    eq(userOauthIdentities.provider, provider)
  );
  const whereCond = requireRemainingBinding
    ? and(
        baseCond,
        sql`(SELECT count(*) FROM ${userOauthIdentities} WHERE ${userOauthIdentities.userId} = ${userId} AND ${userOauthIdentities.siteAgentId} = ${siteAgentId}) > 1`
      )
    : baseCond;
  return db.delete(userOauthIdentities).where(whereCond).returning({ id: userOauthIdentities.id });
}
