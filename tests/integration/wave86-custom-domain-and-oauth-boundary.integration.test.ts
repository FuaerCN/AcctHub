import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  oauthAuthStates,
  siteSettings,
  tenantDomains,
  userOauthIdentities,
  users,
} from '../../worker/db/schema/index';
import { registerUser } from '../../worker/domains/auth/auth.service';
import { resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import { upsertUserOAuthIdentityRepo } from '../../worker/domains/oauth/oauth.repo';
import { handleOAuthCallback, updateSiteOAuthConfig } from '../../worker/domains/oauth/oauth.service';
import { adminAuthorizeDomain } from '../../worker/domains/tenant/domain-auth.service';
import { sha256Hex } from '../../worker/infra/crypto';
import { sealSiteCredential } from '../../worker/infra/site-credential';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 86：自定义域名审批 CAS 防复活、OAuth 错误回跳归属复核、单平台防并发双绑与暂停分站注册拦截', () => {
  let ctx: TestAppContext;
  let agentId: number;
  let ownerUserId: number;
  let buyerUserId: number;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    ctx = await createTestApp();
    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w86-owner@example.test',
        displayName: 'W86 Owner',
        passwordHash: 'hash',
        role: 'agent',
        balance: 0,
      })
      .returning();
    ownerUserId = owner.id;

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: ownerUserId,
        slug: 'w86shop',
        brandName: 'W86 Shop',
        apiKey: 'w86-key',
        apiKeyHash: await sha256Hex('w86-key'),
        status: 'active',
      })
      .returning();
    agentId = agent.id;

    const [buyer] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: agentId,
        email: 'w86-buyer@example.test',
        displayName: 'W86 Buyer',
        passwordHash: 'hash',
        role: 'user',
        balance: 0,
      })
      .returning();
    buyerUserId = buyer.id;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    ctx.close();
  });

  it('1. 域名 approve 外部 Cloudflare I/O 期间遭遇并发吊销，CAS 必须拒绝复活并回收新注册 CF 主机名', async () => {
    const prodEnv = { ...ctx.env, APP_ENV: 'development' };
    const sealedToken = await sealSiteCredential(prodEnv, 'cf_saas_api_token', 'cf-secret-token-w86');
    await ctx.db.insert(siteSettings).values([
      { key: 'cf_saas_zone_id', value: 'zone-w86' },
      { key: 'cf_saas_api_token', value: sealedToken },
    ]);

    const [dom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'race.w86shop.example',
        domainType: 'custom',
        authMode: 'cloudflare_saas',
        status: 'pending_dns',
        verificationToken: 'accthub-verify=w86',
        cfHostnameId: '',
        sslStatus: 'pending',
      })
      .returning();

    const deletedCfIds: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/custom_hostnames') && init?.method === 'POST') {
        // 模拟外部 Cloudflare I/O 期间另一管理员并发吊销该域名
        await ctx.db
          .update(tenantDomains)
          .set({ status: 'revoked', sslStatus: 'revoked', errorMessage: '并发吊销' })
          .where(eq(tenantDomains.id, dom.id));
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'cf-new-orphan-86',
              hostname: 'race.w86shop.example',
              status: 'active',
              ssl: { status: 'active' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/custom_hostnames/cf-new-orphan-86') && init?.method === 'DELETE') {
        deletedCfIds.push('cf-new-orphan-86');
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await expect(
      adminAuthorizeDomain(prodEnv, 1, dom.id, { action: 'approve', expires_at: '', note: '' })
    ).rejects.toThrow(/状态已变更/);

    const [afterRow] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, dom.id));
    expect(afterRow.status).toBe('revoked');
    expect(deletedCfIds).toEqual(['cf-new-orphan-86']);
  });

  it('2. OAuth 回调外部换取令牌失败且窗口内域名被吊销时，错误回跳必须二次拦截为 403 禁止重定向', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'oauth.w86shop.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      sslStatus: 'active',
    });

    await updateSiteOAuthConfig(ctx.env, agentId, {
      callback_base_url: 'https://oauth.w86shop.example',
      providers: {
        google: { enabled: true, client_id: 'gid-w86', client_secret: 'gsec-w86' },
      },
    });

    const rawState = 'oas_w86_revoke_on_err';
    await ctx.db.insert(oauthAuthStates).values({
      stateHash: await sha256Hex(rawState),
      provider: 'google',
      siteAgentId: agentId,
      returnOrigin: 'https://oauth.w86shop.example',
      redirectPath: '/',
      mode: 'login',
      bindUserId: null,
      codeVerifier: 'pkce_w86',
      referralCode: '',
      expiresAt: Date.now() + 60_000,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        // 模拟外部换取 token 窗口内自定义域名被吊销，且上游返回 401
        await ctx.db
          .update(tenantDomains)
          .set({ status: 'revoked' })
          .where(eq(tenantDomains.hostname, 'oauth.w86shop.example'));
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const req = new Request(
      `https://oauth.w86shop.example/api/auth/oauth/google/callback?code=bad&state=${rawState}`
    );
    const tenant = {
      isSubAgent: true,
      agentId,
      ownerUserId,
      slug: 'w86shop',
      brandName: 'W86 Shop',
      brandTagline: null,
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      supportMediaJson: null,
      supportLinksJson: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'custom_domain' as const,
      matchedHostname: 'oauth.w86shop.example',
      isSuspended: false,
    };

    await expect(handleOAuthCallback(ctx.env, req, tenant, 'google', 'bad', rawState)).rejects.toThrow(
      /已失效、过期或不再归属本站/
    );
  });

  it('3. 同一会员同站点同平台原子防并发双绑：第二条不同 providerUserId 写入必须返回 null 且不产生重复记录', async () => {
    const first = await upsertUserOAuthIdentityRepo(ctx.db, {
      siteAgentId: agentId,
      userId: buyerUserId,
      provider: 'google',
      providerUserId: 'google-sub-A',
      unionId: '',
      email: 'a@example.test',
      nickname: 'User A',
      avatarUrl: '',
    });
    expect(first).toBe(buyerUserId);

    const second = await upsertUserOAuthIdentityRepo(ctx.db, {
      siteAgentId: agentId,
      userId: buyerUserId,
      provider: 'google',
      providerUserId: 'google-sub-B',
      unionId: '',
      email: 'b@example.test',
      nickname: 'User B',
      avatarUrl: '',
    });
    expect(second).toBeNull();

    const rows = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(eq(userOauthIdentities.userId, buyerUserId));
    expect(rows).toHaveLength(1);
    expect(rows[0].providerUserId).toBe('google-sub-A');
  });

  it('4. 暂停营业分站禁止新会员注册，且 SSO 目标域名解析不依赖 Cloudflare API Token 解密', async () => {
    await ctx.db.insert(siteSettings).values([
      { key: 'neutral_base_domain', value: 'sites.accthub.example' },
      // 写入损坏的密文，验证 resolveAgentTargetOrigin 走轻量引导配置而不解密 cf_saas_api_token
      { key: 'cf_saas_api_token', value: 'enc:v1:corrupted-payload' },
    ]);

    const origin = await resolveAgentTargetOrigin(
      { ...ctx.env, APP_ENV: 'production' },
      new Request('https://main.accthub.example/api/auth/sso/ticket'),
      { id: agentId, slug: 'w86shop' }
    );
    expect(origin).toBe('https://w86shop.sites.accthub.example');

    const suspendedTenant = {
      isSubAgent: true,
      agentId,
      ownerUserId,
      slug: 'w86shop',
      brandName: 'W86 Shop',
      brandTagline: null,
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      supportMediaJson: null,
      supportLinksJson: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'neutral_subdomain' as const,
      matchedHostname: 'w86shop.sites.accthub.example',
      isSuspended: true,
    };

    await expect(
      registerUser(
        ctx.env,
        new Request('https://w86shop.sites.accthub.example/api/auth/register', { method: 'POST' }),
        suspendedTenant,
        { email: 'new-member@example.test', password: 'Password123!' }
      )
    ).rejects.toThrow(/暂停营业/);
  });
});
