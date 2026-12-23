import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, agentTiers, siteSettings, tenantDomains, users } from '../../worker/db/schema/index';
import {
  assertRuntimeOAuthOriginOwned,
  assertValidOAuthCallbackBaseUrl,
} from '../../worker/domains/oauth/oauth.domain-guard';
import { fetchOAuthUserProfile } from '../../worker/domains/oauth/oauth.providers';
import {
  canonicalizeHttpOrigin,
  deleteCloudflareCustomHostname,
  registerOrSyncCustomHostname,
} from '../../worker/infra/cloudflare-saas';
import { sha256Hex } from '../../worker/infra/crypto';
import { sealSiteCredential } from '../../worker/infra/site-credential';
import { createTestApp, type TestAppContext } from './helpers/test-app';

function createTrackedResponse(
  body: string,
  status: number,
  headers?: Record<string, string>
): { response: Response; cancelSpy: ReturnType<typeof vi.fn> } {
  const cancelSpy = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
    cancel() {
      cancelSpy();
    },
  });
  return {
    response: new Response(stream, { status, headers }),
    cancelSpy,
  };
}

describe('Wave 103：生产 OAuth 端口边界拦截、HTTP(S) Origin 强校验与外部流式响应释放', () => {
  let ctx: TestAppContext;
  let agentId: number;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    ctx = await createTestApp();

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w103_pro',
        name: 'W103 Pro',
        allowCustomDomain: 1,
        maxCustomDomains: 5,
      })
      .returning();

    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w103-owner@example.test',
        displayName: 'W103 Owner',
        passwordHash: 'hash',
        role: 'agent',
        balance: 0,
      })
      .returning();

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        tierId: tier.id,
        slug: 'w103shop',
        brandName: 'W103 Shop',
        apiKey: 'w103-key',
        apiKeyHash: await sha256Hex('w103-key'),
        status: 'active',
      })
      .returning();
    agentId = agent.id;

    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'shop.w103.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual',
      status: 'active',
      verificationToken: 'accthub-verify=w103',
      cfHostnameId: 'cf-w103-1',
      sslStatus: 'active',
      errorMessage: '',
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 生产环境 OAuth 回调与回跳域名严禁携带非标准端口，标准 HTTPS 域名正常放行', async () => {
    const prodEnv = {
      ...ctx.env,
      APP_ENV: 'production',
      MAIN_HOSTNAMES: 'main.w103.example',
    };

    // 分站已激活自定义域名：标准 HTTPS 端口放行
    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, agentId, 'https://shop.w103.example')
    ).resolves.toBeUndefined();

    // 分站已激活自定义域名携带非标准端口：配置态与运行态双拦截
    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, agentId, 'https://shop.w103.example:8443')
    ).rejects.toThrow('非标准端口');
    await expect(
      assertRuntimeOAuthOriginOwned(prodEnv, ctx.db, agentId, 'https://shop.w103.example:8443')
    ).rejects.toThrow('已失效、过期或不再归属本站');

    // 主站白名单域名携带非标准端口同样硬拦截，标准 HTTPS 放行
    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, 0, 'https://main.w103.example')
    ).resolves.toBeUndefined();
    await expect(
      assertValidOAuthCallbackBaseUrl(prodEnv, ctx.db, 0, 'https://main.w103.example:9443')
    ).rejects.toThrow('非标准端口');

    // 开发测试环境允许本地调试端口
    await expect(
      assertValidOAuthCallbackBaseUrl(ctx.env, ctx.db, agentId, 'http://w103shop.localhost:8787')
    ).resolves.toBeUndefined();
  });

  it('2. canonicalizeHttpOrigin 严格拒绝非 http(s) 协议与空主机名，并规范化 FQDN 尾点', () => {
    expect(canonicalizeHttpOrigin('https://SHOP.W103.EXAMPLE.')).toBe('https://shop.w103.example');
    expect(canonicalizeHttpOrigin('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(() => canonicalizeHttpOrigin('file:///etc/passwd')).toThrow('Unsupported origin protocol');
    expect(() => canonicalizeHttpOrigin('javascript:alert(1)')).toThrow('Unsupported origin protocol');
    expect(() => canonicalizeHttpOrigin('ftp://shop.w103.example')).toThrow('Unsupported origin protocol');
  });

  it('3. Cloudflare for SaaS 探测/创建异常与 DELETE 清理均显式取消未消费响应流，且兼容 FQDN 尾点', async () => {
    const sealedToken = await sealSiteCredential(ctx.env, 'cf_saas_api_token', 'cf-token-w103');
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'cf_saas_zone_id', value: 'zone-w103' },
        { key: 'cf_saas_api_token', value: sealedToken },
      ])
      .onConflictDoNothing();

    // 场景 A：已有 cfHostnameId 探测返回 502，随后创建返回 302 重定向 -> 两条响应流均应 cancel()
    const check502 = createTrackedResponse('bad gateway', 502);
    const create302 = createTrackedResponse('redirect', 302, { Location: 'https://evil.test' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(check502.response)
      .mockResolvedValueOnce(create302.response);
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const redirectResult = await registerOrSyncCustomHostname(ctx.env, 'shop.w103.example', 'cf-old-id');
    expect(redirectResult.status).toBe('pending');
    expect(redirectResult.error).toContain('意外重定向');
    expect(check502.cancelSpy).toHaveBeenCalledTimes(1);
    expect(create302.cancelSpy).toHaveBeenCalledTimes(1);

    // 场景 B：CF 返回带尾点 FQDN 且 status/ssl 均 active -> 规范化匹配成功
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          result: {
            id: 'cf-w103-1',
            hostname: 'SHOP.W103.EXAMPLE.',
            status: 'active',
            ssl: { status: 'active' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const fqdnResult = await registerOrSyncCustomHostname(ctx.env, 'shop.w103.example', 'cf-w103-1');
    expect(fqdnResult.status).toBe('active');

    // 场景 C：DELETE 清理响应流必须显式 cancel()
    const del200 = createTrackedResponse('{"success":true}', 200);
    globalThis.fetch = vi.fn().mockResolvedValueOnce(del200.response) as unknown as typeof fetch;
    await deleteCloudflareCustomHostname(ctx.env, 'cf-w103-1');
    expect(del200.cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('4. OAuth 上游令牌接口返回 3xx 重定向时先释放响应流再安全拦截', async () => {
    const redirectRes = createTrackedResponse('moved', 302, { Location: 'https://evil.test/token' });
    globalThis.fetch = vi.fn().mockResolvedValueOnce(redirectRes.response) as unknown as typeof fetch;

    await expect(
      fetchOAuthUserProfile({
        creds: {
          provider: 'google',
          enabled: true,
          clientId: 'cid-w103',
          clientSecret: 'csec-w103',
        },
        code: 'auth-code-w103',
        redirectUri: 'https://shop.w103.example/api/auth/oauth/google/callback',
        codeVerifier: 'verifier-w103',
      })
    ).rejects.toThrow('异常重定向');
    expect(redirectRes.cancelSpy).toHaveBeenCalledTimes(1);
  });
});
