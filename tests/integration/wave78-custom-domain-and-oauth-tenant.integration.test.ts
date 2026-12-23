import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  oauthAuthStates,
  oauthExchangeTickets,
  siteSettings,
  tenantDomains,
  tenantSettings,
  users,
} from '../../worker/db/schema/index';
import { updateAdminSaasPolicy } from '../../worker/domains/admin/admin.saas.service';
import type { ActiveAgentContext } from '../../worker/domains/agent/agent.guard';
import { mapAgentRow, mapAuthUserRow } from '../../worker/domains/auth/auth.repo';
import { issueTenantSsoTicket, resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import { updateSiteOAuthConfig } from '../../worker/domains/oauth/oauth.bindings.service';
import { handleOAuthCallback } from '../../worker/domains/oauth/oauth.service';
import { updateTenantDomainNonRevokedCasRepo } from '../../worker/domains/tenant/domain-auth.repo';
import {
  adminAuthorizeDomain,
  deleteAgentDomain,
  verifyAgentDomainById,
} from '../../worker/domains/tenant/domain-auth.service';
import { resolveTenantContext } from '../../worker/domains/tenant/tenant.service';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 78：自定义域名并发吊销 CAS 防复活、OAuth 外部交换后回跳归属二次复核、SSO 非开发环境一致性与吊销域策略防黑洞', () => {
  let ctx: TestAppContext;
  let adminUserId: number;
  let agentUserId: number;
  let agentId: number;
  let agentCtx: ActiveAgentContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [admin] = await ctx.db
      .insert(users)
      .values({
        email: 'w78-admin@example.test',
        passwordHash: 'hash_w78_admin',
        displayName: 'Wave78 Admin',
        role: 'admin',
        balance: 0,
      })
      .returning({ id: users.id });
    adminUserId = admin.id;

    const [u1] = await ctx.db
      .insert(users)
      .values({
        email: 'w78-agent@example.test',
        passwordHash: 'hash_w78_agent',
        displayName: 'Wave78 Agent',
        role: 'agent',
        balance: 0,
      })
      .returning();
    agentUserId = u1.id;

    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: u1.id,
        slug: 'w78shop',
        brandName: 'Wave78 Shop',
        apiKey: 'ak_w78_1',
        status: 'active',
      })
      .returning();
    agentId = a1.id;

    agentCtx = {
      user: mapAuthUserRow(u1),
      agent: mapAgentRow(a1),
      agentRow: a1,
      tier: null,
      tenant: await resolveTenantContext(new Request('http://w78shop.localhost/api/bootstrap'), ctx.env),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W78-1] blocks TOCTOU resurrection during verify/sync/set_expiry and commits revoke to D1 before Cloudflare DELETE', async () => {
    await ctx.db.insert(siteSettings).values([
      { key: 'cf_saas_zone_id', value: 'zone_w78' },
      { key: 'cf_saas_api_token', value: 'cf_tok_w78' },
    ]);

    const [dom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'race.w78.example',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'cloudflare_saas',
        status: 'pending_dns',
        verificationToken: 'accthub-verify=w78tok1',
        cfHostnameId: '',
        sslStatus: 'pending',
      })
      .returning();

    const deletedCfIds: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/custom_hostnames') && method === 'POST') {
        // 模拟 Cloudflare API 在途期间管理员并发吊销该域名
        await ctx.db
          .update(tenantDomains)
          .set({ status: 'revoked', isPrimary: 0, sslStatus: 'revoked' })
          .where(eq(tenantDomains.id, dom.id));
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'cf_new_orphan_1',
              hostname: 'race.w78.example',
              status: 'active',
              ssl: { status: 'active' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/custom_hostnames/') && method === 'DELETE') {
        const id = url.split('/custom_hostnames/')[1] || '';
        deletedCfIds.push(id);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    await expect(verifyAgentDomainById(ctx.env, agentCtx, dom.id)).rejects.toMatchObject({ status: 409 });

    const [afterVerify] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, dom.id));
    expect(afterVerify.status).toBe('revoked');
    expect(deletedCfIds).toContain('cf_new_orphan_1');

    // CAS 校验：已吊销域名拒绝 set_expiry 反向覆盖
    const casRes = await updateTenantDomainNonRevokedCasRepo(ctx.db, dom.id, {
      status: 'active',
      expiresAt: '2099-01-01 00:00:00',
    });
    expect(casRes).toBeNull();

    // 验证 revoke 先落库 revoked 再调用 Cloudflare DELETE，期间分站无法趁机自行删库绕过吊销
    const [dom2] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'revoke-order.w78.example',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'cloudflare_saas',
        status: 'active',
        verificationToken: 'accthub-verify=w78tok2',
        cfHostnameId: 'cf_active_2',
        sslStatus: 'active',
      })
      .returning();

    let selfDeleteRejectedDuringCfDelete = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/custom_hostnames/cf_active_2') && method === 'DELETE') {
        try {
          await deleteAgentDomain(ctx.env, agentCtx, dom2.id);
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            'status' in err &&
            (err as { status: number }).status === 403
          ) {
            selfDeleteRejectedDuringCfDelete = true;
          }
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    await adminAuthorizeDomain(ctx.env, adminUserId, dom2.id, { action: 'revoke', note: '违规吊销' });
    expect(selfDeleteRejectedDuringCfDelete).toBe(true);
    const [afterRevoke] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, dom2.id));
    expect(afterRevoke).toBeDefined();
    expect(afterRevoke.status).toBe('revoked');
  });

  it('[W78-2] aborts OAuth ticket minting with 403 if returnOrigin domain is revoked while provider profile fetch is in flight', async () => {
    const [dom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'oauth.w78.example',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'accthub-verify=w78oauth',
        sslStatus: 'active',
      })
      .returning();

    await updateSiteOAuthConfig(ctx.env, agentId, {
      callback_base_url: 'https://oauth.w78.example',
      providers: {
        google: {
          enabled: true,
          client_id: 'w78-google-cid',
          client_secret: 'w78-google-sec',
        },
      },
    });

    const rawState = 'oas_w78_inflight_revoke_state';
    await ctx.db.insert(oauthAuthStates).values({
      stateHash: await sha256Hex(rawState),
      provider: 'google',
      siteAgentId: agentId,
      returnOrigin: 'https://oauth.w78.example',
      redirectPath: '/account',
      mode: 'login',
      bindUserId: null,
      codeVerifier: 'pkce_w78_verifier',
      referralCode: '',
      expiresAt: Date.now() + 300_000,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('oauth2.googleapis.com/token')) {
        // 模拟外部 OAuth Token 交换期间管理员吊销了分站自定义域名
        await ctx.db
          .update(tenantDomains)
          .set({ status: 'revoked', isPrimary: 0, sslStatus: 'revoked' })
          .where(eq(tenantDomains.id, dom.id));
        return new Response(JSON.stringify({ access_token: 'ya29_w78_tok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
        return new Response(
          JSON.stringify({
            sub: 'google_sub_w78',
            email: 'buyer-w78@example.test',
            email_verified: true,
            name: 'Buyer W78',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const req = new Request(
      `https://oauth.w78.example/api/auth/oauth/google/callback?code=w78_code&state=${rawState}`
    );
    const tenant = await resolveTenantContext(req, ctx.env);
    expect(tenant.isSubAgent).toBe(true);

    await expect(
      handleOAuthCallback(ctx.env, req, tenant, 'google', 'w78_code', rawState)
    ).rejects.toMatchObject({ status: 403 });

    const tickets = await ctx.db
      .select()
      .from(oauthExchangeTickets)
      .where(eq(oauthExchangeTickets.siteAgentId, agentId));
    expect(tickets).toHaveLength(0);
  });

  it('[W78-3] aligns resolveAgentTargetOrigin with isDevOrTestEnv in staging and rejects SSO issuance on suspended tenant', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'staging-shop.w78.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      verificationToken: 'accthub-verify=w78stg',
      sslStatus: 'active',
    });

    const stagingEnv = { ...ctx.env, APP_ENV: 'staging' };
    const localReq = new Request('http://localhost:8787/api/auth/sso/ticket');
    const stagingOrigin = await resolveAgentTargetOrigin(stagingEnv, localReq, {
      id: agentId,
      slug: 'w78shop',
    });
    expect(stagingOrigin).toBe('https://staging-shop.w78.example');

    const devOrigin = await resolveAgentTargetOrigin(ctx.env, localReq, {
      id: agentId,
      slug: 'w78shop',
    });
    expect(devOrigin).toBe('http://w78shop.localhost:8787');

    const suspendedTenant = {
      ...(await resolveTenantContext(new Request('https://staging-shop.w78.example/api/bootstrap'), ctx.env)),
      isSuspended: true,
    };
    await expect(
      issueTenantSsoTicket(
        ctx.env,
        new Request('https://staging-shop.w78.example/api/auth/sso/ticket'),
        suspendedTenant
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it('[W78-4] prevents global SaaS main_hostnames from colliding with revoked tenant_domains to avoid self-blackholing', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'revoked-blackhole.w78.example',
      domainType: 'custom',
      isPrimary: 0,
      authMode: 'manual_approval',
      status: 'revoked',
      verificationToken: 'accthub-verify=w78bh',
      sslStatus: 'revoked',
    });

    await expect(
      updateAdminSaasPolicy(ctx.env, {
        main_hostnames: 'revoked-blackhole.w78.example',
      })
    ).rejects.toMatchObject({ status: 400 });

    const saved = await ctx.db.select().from(tenantSettings).where(eq(tenantSettings.ownerAgentId, agentId));
    expect(Array.isArray(saved)).toBe(true);
    expect(agentUserId).toBeGreaterThan(0);
  });
});
