import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agents, ipBlacklist, oauthAuthStates, tenantDomains, users } from '../../worker/db/schema/index';
import { handleOAuthCancelCallback } from '../../worker/domains/oauth/oauth.service';
import {
  deleteAgentDomainNonRevokedCasRepo,
  setPrimaryTenantDomainRepo,
} from '../../worker/domains/tenant/domain-auth.repo';
import { resolveTenantContext } from '../../worker/domains/tenant/tenant.service';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 70：生产环境回环/本地子域硬拦截、分站域名主域切换与删库 SQL CAS 防吊销竞态、OAuth 取消回调黑名单守卫', () => {
  let ctx: TestAppContext;
  let agentId: number;
  let otherAgentId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [u1] = await ctx.db
      .insert(users)
      .values({
        email: 'w70-agent1@example.test',
        passwordHash: 'hash_w70_1',
        displayName: 'Wave70 Agent 1',
        role: 'member',
        balance: 0,
      })
      .returning({ id: users.id });
    const [u2] = await ctx.db
      .insert(users)
      .values({
        email: 'w70-agent2@example.test',
        passwordHash: 'hash_w70_2',
        displayName: 'Wave70 Agent 2',
        role: 'member',
        balance: 0,
      })
      .returning({ id: users.id });

    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: u1.id,
        slug: 'w70site',
        brandName: 'Wave70 Site',
        apiKey: 'ak_w70_1',
        status: 'active',
      })
      .returning({ id: agents.id });
    const [a2] = await ctx.db
      .insert(agents)
      .values({
        userId: u2.id,
        slug: 'w70other',
        brandName: 'Wave70 Other',
        apiKey: 'ak_w70_2',
        status: 'active',
      })
      .returning({ id: agents.id });

    agentId = a1.id;
    otherAgentId = a2.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('[W70-1] hard-blocks localhost, 127.0.0.1, and <slug>.localhost in production while preserving local_subdomain in test/dev', async () => {
    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      MAIN_HOSTNAMES: 'main.accthub.example',
    };

    const prodLoopback = await resolveTenantContext(new Request('https://localhost/api/bootstrap'), prodEnv);
    expect(prodLoopback.isUnauthorizedDomain).toBe(true);
    expect(prodLoopback.resolvedVia).toBe('unauthorized');

    const prodIpLoopback = await resolveTenantContext(
      new Request('https://127.0.0.1/api/bootstrap'),
      prodEnv
    );
    expect(prodIpLoopback.isUnauthorizedDomain).toBe(true);
    expect(prodIpLoopback.resolvedVia).toBe('unauthorized');

    const prodLocalSub = await resolveTenantContext(
      new Request('https://w70site.localhost/api/bootstrap'),
      prodEnv
    );
    expect(prodLocalSub.isUnauthorizedDomain).toBe(true);
    expect(prodLocalSub.resolvedVia).toBe('unauthorized');
    expect(prodLocalSub.isSubAgent).toBe(false);

    // 开发/测试环境继续将 <slug>.localhost 解析到分站，用于本地多租户开发
    const testLocalSub = await resolveTenantContext(
      new Request('http://w70site.localhost/api/bootstrap'),
      ctx.env
    );
    expect(testLocalSub.isUnauthorizedDomain).toBeUndefined();
    expect(testLocalSub.isSubAgent).toBe(true);
    expect(testLocalSub.agentId).toBe(agentId);
    expect(testLocalSub.resolvedVia).toBe('local_subdomain');
  });

  it('[W70-2] refuses promoting revoked or expired domains in setPrimaryTenantDomainRepo SQL CAS without demoting current primary', async () => {
    const [primaryDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'primary.w70.example',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'tok_p',
      })
      .returning();
    const [revokedDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'revoked.w70.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'revoked',
        verificationToken: 'tok_r',
      })
      .returning();
    const [expiredDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'expired.w70.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        expiresAt: '2020-01-01 00:00:00',
        verificationToken: 'tok_e',
      })
      .returning();
    const [validDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'valid.w70.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'tok_v',
      })
      .returning();

    expect(await setPrimaryTenantDomainRepo(ctx.db, agentId, revokedDom.id)).toBe(false);
    expect(await setPrimaryTenantDomainRepo(ctx.db, agentId, expiredDom.id)).toBe(false);

    const [primaryStill] = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, primaryDom.id));
    expect(primaryStill.isPrimary).toBe(1);

    expect(await setPrimaryTenantDomainRepo(ctx.db, agentId, validDom.id)).toBe(true);
    const [primaryAfter] = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, primaryDom.id));
    const [validAfter] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, validDom.id));
    expect(primaryAfter.isPrimary).toBe(0);
    expect(validAfter.isPrimary).toBe(1);
  });

  it('[W70-3] blocks deleting revoked or cross-tenant domains in deleteAgentDomainNonRevokedCasRepo SQL CAS', async () => {
    const [revokedDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'banned.w70.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'revoked',
        verificationToken: 'tok_ban',
      })
      .returning();
    const [activeDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'normal.w70.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'tok_ok',
      })
      .returning();

    // 已吊销域名不得被分站 CAS 删除
    expect(await deleteAgentDomainNonRevokedCasRepo(ctx.db, agentId, revokedDom.id)).toBe(false);
    const [stillBanned] = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, revokedDom.id));
    expect(stillBanned).toBeDefined();
    expect(stillBanned.status).toBe('revoked');

    // 跨租户删除必须被拒绝
    expect(await deleteAgentDomainNonRevokedCasRepo(ctx.db, otherAgentId, activeDom.id)).toBe(false);

    // 站点所有者删除未吊销域名成功
    expect(await deleteAgentDomainNonRevokedCasRepo(ctx.db, agentId, activeDom.id)).toBe(true);
    const remaining = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, activeDom.id));
    expect(remaining).toHaveLength(0);
  });

  it('[W70-4] blocks blacklisted IP in handleOAuthCancelCallback before consuming in-flight OAuth state', async () => {
    await ctx.db.insert(ipBlacklist).values({
      ipPattern: '203.0.113.70',
      reason: 'Wave70 adversarial IP block',
    });

    const rawState = 'oas_w70_cancel_state_token';
    const stateHash = await sha256Hex(rawState);
    await ctx.db.insert(oauthAuthStates).values({
      stateHash,
      provider: 'github',
      siteAgentId: agentId,
      returnOrigin: 'http://w70site.localhost',
      redirectPath: '/',
      mode: 'login',
      codeVerifier: 'pkce_w70_verifier',
      expiresAt: Date.now() + 300_000,
    });

    const req = new Request('http://w70site.localhost/api/auth/oauth/github/callback?error=access_denied', {
      headers: { 'CF-Connecting-IP': '203.0.113.70' },
    });
    const tenant = await resolveTenantContext(req, ctx.env);

    await expect(
      handleOAuthCancelCallback(ctx.env, req, tenant, 'github', rawState, 'access_denied')
    ).rejects.toMatchObject({ status: 403 });

    const [stateAfter] = await ctx.db
      .select()
      .from(oauthAuthStates)
      .where(eq(oauthAuthStates.stateHash, stateHash));
    expect(stateAfter.usedAt).toBeNull();
  });
});
