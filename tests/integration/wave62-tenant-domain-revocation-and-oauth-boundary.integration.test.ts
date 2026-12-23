import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, agentTiers, siteSettings, tenantDomains, users } from '../../worker/db/schema/index';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import {
  assertRuntimeOAuthOriginOwned,
  assertValidOAuthCallbackBaseUrl,
} from '../../worker/domains/oauth/oauth.domain-guard';
import { sanitizeOAuthAvatarUrl } from '../../worker/domains/oauth/oauth.providers';
import { adminAuthorizeDomain } from '../../worker/domains/tenant/domain-auth.service';
import { findPrimaryActiveHostname } from '../../worker/domains/tenant/tenant.repo';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 62：分站已吊销域名防自删绕过、CF SaaS 审批凭证同步、生产 OAuth 回环与头像协议守卫', () => {
  let ctx: TestAppContext;
  let adminId: number;

  let agentId: number;
  let agentSlug: string;
  let agentToken: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    const [admin] = await ctx.db
      .insert(users)
      .values({
        email: 'w62-admin@accthub.local',
        passwordHash: 'hash',
        displayName: 'W62Admin',
        role: 'admin',
      })
      .returning();
    if (!admin) throw new Error('seed admin failed');
    adminId = admin.id;

    const [agentOwner] = await ctx.db
      .insert(users)
      .values({
        email: 'w62-agent@accthub.local',
        passwordHash: 'hash',
        displayName: 'W62Agent',
        role: 'user',
      })
      .returning();
    if (!agentOwner) throw new Error('seed agent owner failed');
    agentSlug = 'w62shop';

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w62_pro',
        name: 'W62 Pro',
        allowCustomDomain: 1,
        maxCustomDomains: 4,
        allowPrivateProducts: 1,
        allowOwnPayment: 1,
      })
      .returning();
    if (!tier) throw new Error('seed tier failed');

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentOwner.id,
        tierId: tier.id,
        slug: agentSlug,
        brandName: 'W62 Shop',
        apiKey: 'ak_w62_test_key',
        status: 'active',
      })
      .returning();
    if (!agent) throw new Error('seed agent failed');
    agentId = agent.id;

    agentToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: agentOwner.id, role: 'user', siteAgentId: 0, sessionVersion: 0 },
      agent.id
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.close();
  });

  it('1. 平台吊销分站自定义域名后，分站禁止通过 DELETE 自删记录规避封禁与重绑', async () => {
    const [domain] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'banned-w62.example',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        sslStatus: 'active',
      })
      .returning();
    if (!domain) throw new Error('seed domain failed');

    // 总控吊销该域名
    const revokeRes = await adminAuthorizeDomain(ctx.env, adminId, domain.id, {
      action: 'revoke',
      note: '违规内容吊销',
    });
    expect(revokeRes.ok).toBe(true);

    // 分站尝试自删已吊销域名以抹除封禁记录 → 必须 403 硬拦截
    const delRes = await ctx.jsonRequest<{ error?: string }>(
      `http://${agentSlug}.localhost/api/agent/domains/${domain.id}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${agentToken}`,
        },
      }
    );
    expect(delRes.status).toBe(403);
    expect(delRes.data.error).toContain('吊销');

    // 数据库记录仍完整保留为 revoked，且重绑继续被拒
    const [stillRevoked] = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, domain.id))
      .limit(1);
    expect(stillRevoked?.status).toBe('revoked');

    const rebindRes = await ctx.jsonRequest<{ error?: string }>(
      `http://${agentSlug}.localhost/api/agent/domains`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${agentToken}`,
        },
        body: JSON.stringify({ hostname: 'banned-w62.example' }),
      }
    );
    expect(rebindRes.status).toBe(403);
  });

  it('2. 总控批准与同步 CF SaaS 域名时完整回写 cfHostnameId、重置 sslStatus=active 并自动递补主域', async () => {
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'cf_saas_zone_id', value: 'zone_w62' },
        { key: 'cf_saas_api_token', value: 'cf_tok_w62' },
      ])
      .onConflictDoNothing();

    const [revokedDomain] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'reapprove-w62.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'cloudflare_saas',
        status: 'revoked',
        cfHostnameId: '',
        sslStatus: 'revoked',
      })
      .returning();
    if (!revokedDomain) throw new Error('seed revoked domain failed');

    const [pendingDomain] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'sync-w62.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'cloudflare_saas',
        status: 'pending_dns',
        cfHostnameId: 'cf-old-sync-w62',
        sslStatus: 'pending',
      })
      .returning();
    if (!pendingDomain) throw new Error('seed pending domain failed');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/custom_hostnames/cf-old-sync-w62')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'cf-old-sync-w62',
              hostname: 'sync-w62.example',
              status: 'active',
              ssl: { status: 'active' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            id: 'cf-new-approved-w62',
            hostname: 'reapprove-w62.example',
            status: 'active',
            ssl: { status: 'active' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k1',
        keys: { k1: Buffer.alloc(32, 7).toString('base64') },
      }),
    };

    // 2a. 先用 sync 激活 pendingDomain，验证自动递补为主域
    const syncRes = await adminAuthorizeDomain(prodEnv, adminId, pendingDomain.id, {
      action: 'sync',
      note: '',
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.domain.status).toBe('active');
    expect(syncRes.domain.ssl_status).toBe('active');
    const [syncedRow] = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, pendingDomain.id))
      .limit(1);
    expect(syncedRow?.isPrimary).toBe(1);

    // 2b. 再用 approve 重新批准曾吊销的 revokedDomain，验证 cfHostnameId 与 sslStatus 正确覆盖为 active
    const approveRes = await adminAuthorizeDomain(prodEnv, adminId, revokedDomain.id, {
      action: 'approve',
      note: '',
    });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.domain.cf_hostname_id).toBe('cf-new-approved-w62');
    expect(approveRes.domain.ssl_status).toBe('active');
    expect(approveRes.domain.status).toBe('active');
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('3. 生产环境 OAuth 域名守卫硬拦截本地回环地址与空 Origin（Fail-Closed）', async () => {
    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k1',
        keys: { k1: Buffer.alloc(32, 7).toString('base64') },
      }),
    };

    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, 0, 'http://localhost:8787')
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, 0, 'https://127.0.0.1')
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, 0, 'http://shop.example.com')
    ).rejects.toMatchObject({ status: 400 });

    await expect(assertRuntimeOAuthOriginOwned(prodEnv, ctx.db, agentId, '')).rejects.toMatchObject({
      status: 403,
    });
    await expect(assertRuntimeOAuthOriginOwned(prodEnv, ctx.db, 0, '   ')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('4. OAuth 头像 URL 协议净化阻断危险协议，且 findPrimaryActiveHostname 确定性返回主域或最新活跃域', async () => {
    expect(sanitizeOAuthAvatarUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeOAuthAvatarUrl('data:image/svg+xml,<svg/>')).toBe('');
    expect(sanitizeOAuthAvatarUrl('file:///etc/passwd')).toBe('');
    expect(sanitizeOAuthAvatarUrl('not-a-url')).toBe('');
    expect(sanitizeOAuthAvatarUrl('https://cdn.example.com/avatar.png')).toBe(
      'https://cdn.example.com/avatar.png'
    );

    const [older] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'older-w62.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        sslStatus: 'active',
      })
      .returning();
    const [newer] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'newer-w62.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        sslStatus: 'active',
      })
      .returning();
    if (!older || !newer) throw new Error('seed active domains failed');

    // 无 isPrimary=1 时确定性返回最新活跃域（id 最大）
    expect(await findPrimaryActiveHostname(ctx.db, agentId)).toBe('newer-w62.example');

    // 指定 older 为 isPrimary=1 后优先返回主域
    await ctx.db.update(tenantDomains).set({ isPrimary: 1 }).where(eq(tenantDomains.id, older.id));
    expect(await findPrimaryActiveHostname(ctx.db, agentId)).toBe('older-w62.example');
  });
});
