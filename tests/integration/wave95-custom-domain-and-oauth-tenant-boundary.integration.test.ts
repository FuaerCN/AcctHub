import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  oauthAuthStates,
  siteSettings,
  tenantDomains,
  users,
} from '../../worker/db/schema/index';
import { fetchOAuthUserProfile } from '../../worker/domains/oauth/oauth.providers';
import { handleOAuthCallback, updateSiteOAuthConfig } from '../../worker/domains/oauth/oauth.service';
import { adminAuthorizeDomain, bindAgentDomain } from '../../worker/domains/tenant/domain-auth.service';
import { sha256Hex } from '../../worker/infra/crypto';
import { sealSiteCredential } from '../../worker/infra/site-credential';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 95：分站自定义域名并发防泄漏、原子主域切换与 OAuth 租户边界加固', () => {
  let ctx: TestAppContext;
  let agentId: number;
  let ownerUserId: number;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    ctx = await createTestApp();

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w95_pro',
        name: 'W95 Pro',
        allowCustomDomain: 1,
        maxCustomDomains: 5,
      })
      .returning();

    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w95-owner@example.test',
        displayName: 'W95 Owner',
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
        tierId: tier.id,
        slug: 'w95shop',
        brandName: 'W95 Shop',
        apiKey: 'w95-key',
        apiKeyHash: await sha256Hex('w95-key'),
        status: 'active',
      })
      .returning();
    agentId = agent.id;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    ctx.close();
  });

  async function seedCloudflareSaasSettings(targetEnv = ctx.env) {
    const sealedToken = await sealSiteCredential(targetEnv, 'cf_saas_api_token', 'cf-secret-token-w95');
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'cf_saas_zone_id', value: 'zone-w95' },
        { key: 'cf_saas_api_token', value: sealedToken },
        { key: 'saas_cname_target', value: 'cname.accthub.test' },
      ])
      .onConflictDoNothing();
  }

  it('1. GitHub OAuth 邮箱核验严格收口：/user/emails 异常或空邮箱 verified 记录绝不向未验证公开邮箱传递 emailVerified=true', async () => {
    // 场景 A：/user/emails 返回空白 email 但 verified=true，同时 /user 返回未验证公开邮箱 victim@example.test
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('github.com/login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'gho_w95_tok' }), { status: 200 });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 95001, login: 'attacker', email: 'victim@example.test' }), {
          status: 200,
        });
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(JSON.stringify([{ email: '   ', primary: true, verified: true }]), {
          status: 200,
        });
      }
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;

    const profileA = await fetchOAuthUserProfile({
      creds: { provider: 'github', enabled: true, clientId: 'cid', clientSecret: 'csec' },
      code: 'code-a',
      redirectUri: 'https://shop.w95.test/api/auth/oauth/github/callback',
      codeVerifier: 'v',
    });
    expect(profileA.email).toBe('victim@example.test');
    expect(profileA.emailVerified).toBe(false);

    // 场景 B：/user/emails 返回 HTTP 500 且 body 为数组，仍严格判定 emailVerified=false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('github.com/login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'gho_w95_tok2' }), { status: 200 });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 95002, login: 'attacker2', email: 'victim@example.test' }), {
          status: 200,
        });
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(
          JSON.stringify([{ email: 'victim@example.test', primary: true, verified: true }]),
          { status: 500 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;

    const profileB = await fetchOAuthUserProfile({
      creds: { provider: 'github', enabled: true, clientId: 'cid', clientSecret: 'csec' },
      code: 'code-b',
      redirectUri: 'https://shop.w95.test/api/auth/oauth/github/callback',
      codeVerifier: 'v',
    });
    expect(profileB.emailVerified).toBe(false);
  });

  it('2. adminAuthorizeDomain(approve)：过期 expires_at 先于 Cloudflare 外部调用拦截，且同步未就绪期间并发吊销自动清理孤儿 Custom Hostname', async () => {
    const prodEnv = { ...ctx.env, APP_ENV: 'development' };
    await seedCloudflareSaasSettings(prodEnv);

    const [domainRow] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId,
        hostname: 'approve-w95.example.test',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'cloudflare_saas',
        status: 'pending_dns',
        verificationToken: 'tok-w95',
        cfHostnameId: '',
        sslStatus: 'pending',
      })
      .returning();

    const cfCalls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      cfCalls.push({ method, url });
      // 在 Cloudflare 创建新 Custom Hostname 期间模拟另一管理端并发吊销该域名
      if (method === 'POST' && url.includes('/custom_hostnames')) {
        await ctx.db
          .update(tenantDomains)
          .set({ status: 'revoked' })
          .where(eq(tenantDomains.id, domainRow.id));
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'cf-orphan-w95-01',
              hostname: 'approve-w95.example.test',
              status: 'pending',
              ssl: { status: 'pending_validation' },
            },
          }),
          { status: 200 }
        );
      }
      if (method === 'DELETE' && url.includes('/custom_hostnames/cf-orphan-w95-01')) {
        return new Response(JSON.stringify({ success: true, result: { id: 'cf-orphan-w95-01' } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }) as typeof globalThis.fetch;

    // 2a. 过期 expires_at 必须前置拦截，零外部 Cloudflare 调用
    await expect(
      adminAuthorizeDomain(prodEnv, 1, domainRow.id, {
        action: 'approve',
        note: '',
        expires_at: '2020-01-01 00:00:00',
      })
    ).rejects.toThrow('批准授权的到期时间必须晚于当前时间');
    expect(cfCalls).toHaveLength(0);

    // 2b. 合法到期时间进入 CF 同步，返回 pending 且期间并发吊销导致 CAS 落空时，必须自动 DELETE 孤儿 cfHostnameId
    await expect(
      adminAuthorizeDomain(prodEnv, 1, domainRow.id, {
        action: 'approve',
        note: '',
        expires_at: '2099-01-01 00:00:00',
      })
    ).rejects.toThrow('DNS / SSL 实测未通过');

    expect(
      cfCalls.some((c) => c.method === 'DELETE' && c.url.includes('/custom_hostnames/cf-orphan-w95-01'))
    ).toBe(true);

    const [afterRow] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, domainRow.id));
    expect(afterRow.status).toBe('revoked');
    expect(afterRow.cfHostnameId).toBe('');
  });

  it('3. bindAgentDomain 原子主域切换与递补：即时激活新域绝不出现双主域窗口，无活跃主域时自动递补且返回准确 is_primary', async () => {
    await seedCloudflareSaasSettings();

    // 先放一条非活跃待审域（模拟 usedCount > 0 但尚无活跃主域）
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'pending-w95.example.test',
      domainType: 'custom',
      isPrimary: 0,
      authMode: 'manual_approval',
      status: 'pending_review',
      verificationToken: 'tok-p1',
      cfHostnameId: '',
      sslStatus: 'manual',
    });

    let cfSeq = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST' && url.includes('/custom_hostnames')) {
        cfSeq += 1;
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: `cf-active-w95-${cfSeq}`,
              status: 'active',
              ssl: { status: 'active' },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }) as typeof globalThis.fetch;

    const activeCtx = {
      user: { id: ownerUserId, email: 'w95-owner@example.test', role: 'agent' },
      agent: { id: agentId, userId: ownerUserId, slug: 'w95shop', brandName: 'W95 Shop', status: 'active' },
    } as unknown as Parameters<typeof bindAgentDomain>[1];

    // 3a. usedCount = 1 且 is_primary = false，但无活跃主域 -> 即时激活后自动递补为主域
    const res1 = await bindAgentDomain(ctx.env, activeCtx, {
      hostname: 'first-active-w95.example.test',
      is_primary: false,
    });
    expect(res1.domain.status).toBe('active');
    expect(res1.domain.is_primary).toBe(true);

    // 3b. 已有活跃主域，再绑第二个即时激活域且 is_primary = true -> 原子切换，严格仅存 1 个主域
    const res2 = await bindAgentDomain(ctx.env, activeCtx, {
      hostname: 'second-active-w95.example.test',
      is_primary: true,
    });
    expect(res2.domain.status).toBe('active');
    expect(res2.domain.is_primary).toBe(true);

    const allDomains = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.agentId, agentId));
    const primaries = allDomains.filter((d) => d.isPrimary === 1);
    expect(primaries).toHaveLength(1);
    expect(primaries[0].hostname).toBe('second-active-w95.example.test');
  });

  it('4. OAuth 绑定回调：待绑定会员在授权途中被删除时返回准确提示「关联的会员账号不存在」', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'oauth-w95.example.test',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      verificationToken: 'tok-oauth',
      cfHostnameId: '',
      sslStatus: 'active',
    });

    await updateSiteOAuthConfig(ctx.env, agentId, {
      callback_base_url: 'https://oauth-w95.example.test',
      providers: {
        google: { enabled: true, client_id: 'g-cid', client_secret: 'g-sec' },
      },
    });

    const rawState = 'oas_w95_missing_bind_user';
    await ctx.db.insert(oauthAuthStates).values({
      stateHash: await sha256Hex(rawState),
      provider: 'google',
      siteAgentId: agentId,
      returnOrigin: 'https://oauth-w95.example.test',
      redirectPath: '/account',
      mode: 'bind',
      bindUserId: 999_999,
      codeVerifier: 'pkce_w95',
      referralCode: '',
      expiresAt: Date.now() + 60_000,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'g_tok_w95' }), { status: 200 });
      }
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
        return new Response(
          JSON.stringify({ sub: 'sub-w95-1', email: 'u95@example.test', email_verified: true }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;

    const req = new Request('https://oauth-w95.example.test/api/auth/oauth/google/callback?code=c&state=s');
    const tenant = {
      isSubAgent: true,
      agentId,
      ownerUserId,
      isSuspended: false,
    } as Parameters<typeof handleOAuthCallback>[2];

    const redirectUrl = await handleOAuthCallback(ctx.env, req, tenant, 'google', 'c', rawState);
    const parsed = new URL(redirectUrl);
    expect(parsed.origin).toBe('https://oauth-w95.example.test');
    expect(parsed.searchParams.get('error')).toBe('关联的会员账号不存在');
  });
});
