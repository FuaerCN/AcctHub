import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agents, agentTiers, oauthExchangeTickets, tenantDomains, users } from '../../worker/db/schema/index';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { insertOAuthExchangeTicketRepo } from '../../worker/domains/oauth/oauth.repo';
import { exchangeOAuthTicket } from '../../worker/domains/oauth/oauth.service';
import type { TenantContext } from '../../worker/env';
import { sha256Hex } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 54：裸中性基座反溯源、域名树对称互斥、主域/续期状态机与 OAuth 票据核销域名守卫', () => {
  let ctx: TestAppContext;
  let adminToken: string;
  let agentId: number;
  let agentUserId: number;
  let agentSlug: string;
  let agentToken: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    const [admin] = await ctx.db
      .insert(users)
      .values({
        email: 'w54-admin@accthub.local',
        passwordHash: 'hash',
        displayName: 'W54Admin',
        role: 'admin',
      })
      .returning();
    if (!admin) throw new Error('seed admin failed');
    adminToken = await issueAuthSession(ctx.db, ctx.env, {
      id: admin.id,
      role: 'admin',
      siteAgentId: 0,
      sessionVersion: 0,
    });

    const [agentOwner] = await ctx.db
      .insert(users)
      .values({
        email: 'w54-agent@accthub.local',
        passwordHash: 'hash',
        displayName: 'W54Agent',
        role: 'user',
      })
      .returning();
    if (!agentOwner) throw new Error('seed agent owner failed');
    agentUserId = agentOwner.id;
    agentSlug = 'w54shop';

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w54_pro',
        name: 'W54 Pro',
        allowCustomDomain: 1,
        maxCustomDomains: 3,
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
        brandName: 'W54 Shop',
        apiKey: 'ak_w54_test_key',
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
    await ctx.close();
  });

  it('裸访问中性泛子域基座硬拦截（403），且主站 OAuth 配置禁止指向中性泛子域基座', async () => {
    const upd = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        main_hostnames: '',
        neutral_base_domain: 'shops.neutral-w54.example',
      }),
    });
    expect(upd.status).toBe(200);

    // 裸访问中性泛子域基座：不会回落主站，必须 403 UNAUTHORIZED_DOMAIN
    const bareRes = await ctx.jsonRequest<{ code?: string; error?: string }>(
      'https://shops.neutral-w54.example/api/storefront/bootstrap'
    );
    expect(bareRes.status).toBe(403);
    expect(bareRes.data.code).toBe('UNAUTHORIZED_DOMAIN');

    // 合法泛子域仍正常解析到分站
    const subRes = await ctx.jsonRequest<{ tenant: { isSubAgent: boolean; slug: string } }>(
      `https://${agentSlug}.shops.neutral-w54.example/api/storefront/bootstrap`
    );
    expect(subRes.status).toBe(200);
    expect(subRes.data.tenant.isSubAgent).toBe(true);
    expect(subRes.data.tenant.slug).toBe(agentSlug);

    // 主站 OAuth callback_base_url 指向裸中性泛子域基座必须被 403 拒绝
    const badOAuth = await ctx.jsonRequest('/api/admin/oauth/config', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        callback_base_url: 'https://shops.neutral-w54.example',
        providers: {},
      }),
    });
    expect(badOAuth.status).toBe(403);
  });

  it('全局 SaaS 域名策略对主站白名单、CNAME 与泛子域基座执行全对称父子域名树冲突拦截', async () => {
    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'shop.partner-w54.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      sslStatus: 'active',
    });

    // 1. 主站白名单设为已绑定分站域名的父域或子域均必须被 400 拦截
    const parentMain = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ main_hostnames: 'partner-w54.example' }),
    });
    expect(parentMain.status).toBe(400);

    const childMain = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ main_hostnames: 'www.shop.partner-w54.example' }),
    });
    expect(childMain.status).toBe(400);

    // 2. CNAME 接入域或泛子域基座设为分站域名的子域均必须被 400 拦截
    const childCname = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ saas_cname_target: 'edge.shop.partner-w54.example' }),
    });
    expect(childCname.status).toBe(400);

    const childNeutral = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ neutral_base_domain: 'pool.shop.partner-w54.example' }),
    });
    expect(childNeutral.status).toBe(400);
  });

  it('未激活域名禁止抢占分站主域，且 set_expiry 过期与续期双向原子同步 status 与主域递补', async () => {
    const agentHost = `http://${agentSlug}.localhost`;
    const adminAuth = { Authorization: `Bearer ${adminToken}` };
    const agentAuth = { Authorization: `Bearer ${agentToken}` };

    const bind1 = await ctx.jsonRequest<{ domain: { id: number; is_primary: boolean } }>(
      `${agentHost}/api/agent/domains`,
      {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ hostname: 'primary-w54.example', is_primary: true }),
      }
    );
    expect(bind1.status).toBe(200);
    const domain1Id = bind1.data.domain.id;
    // 未审批时不可成为主域
    expect(bind1.data.domain.is_primary).toBe(false);

    // 审批 domain1 后自动晋升为主域
    const approve1 = await ctx.jsonRequest(`/api/admin/domains/${domain1Id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'approve' }),
    });
    expect(approve1.status).toBe(200);

    // 绑定第二个未审批域名且传 is_primary: true，不得顶掉已激活主域
    const bind2 = await ctx.jsonRequest<{ domain: { id: number; is_primary: boolean } }>(
      `${agentHost}/api/agent/domains`,
      {
        method: 'POST',
        headers: agentAuth,
        body: JSON.stringify({ hostname: 'pending-w54.example', is_primary: true }),
      }
    );
    expect(bind2.status).toBe(200);
    expect(bind2.data.domain.is_primary).toBe(false);

    const [d1Row] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, domain1Id));
    expect(d1Row?.isPrimary).toBe(1);

    // 手动将未激活域名设为主域返回 409
    const promotePending = await ctx.jsonRequest(
      `${agentHost}/api/agent/domains/${bind2.data.domain.id}/primary`,
      { method: 'PUT', headers: agentAuth }
    );
    expect(promotePending.status).toBe(409);

    // set_expiry 设为过去时间：status 原子变为 expired 且撤掉主域标记
    const pastExpiry = '2025-01-01 00:00:00';
    const expireRes = await ctx.jsonRequest<{
      status: string;
      domain: { status: string; is_primary: boolean };
    }>(`/api/admin/domains/${domain1Id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'set_expiry', expires_at: pastExpiry }),
    });
    expect(expireRes.status).toBe(200);
    expect(expireRes.data.domain.status).toBe('expired');
    expect(expireRes.data.domain.is_primary).toBe(false);

    // set_expiry 续期至未来时间：status 原子恢复为 active 且自动递补回主域，线上访问立即恢复 200
    const futureExpiry = '2099-12-31 23:59:59';
    const renewRes = await ctx.jsonRequest<{ status: string; domain: { status: string } }>(
      `/api/admin/domains/${domain1Id}/authorize`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ action: 'set_expiry', expires_at: futureExpiry }),
      }
    );
    expect(renewRes.status).toBe(200);
    expect(renewRes.data.domain.status).toBe('active');

    const [d1AfterRenew] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, domain1Id));
    expect(d1AfterRenew?.status).toBe('active');
    expect(d1AfterRenew?.isPrimary).toBe(1);

    const bootAfterRenew = await ctx.jsonRequest<{ tenant: { isSubAgent: boolean; agentId: number } }>(
      'https://primary-w54.example/api/storefront/bootstrap'
    );
    expect(bootAfterRenew.status).toBe(200);
    expect(bootAfterRenew.data.tenant.agentId).toBe(agentId);
  });

  it('exchangeOAuthTicket 在核销前复核运行时域名归属，吊销域名下拦截且不烧毁票据', async () => {
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ neutral_base_domain: 'shops.w54-oauth.example' }),
    });

    await ctx.db.insert(tenantDomains).values({
      agentId,
      hostname: 'revoked-oauth-w54.example',
      domainType: 'custom',
      isPrimary: 0,
      authMode: 'manual_approval',
      status: 'revoked',
      sslStatus: 'revoked',
    });

    const rawTicket = 'aho_wave54_runtime_origin_guard_ticket';
    const ticketHash = await sha256Hex(rawTicket);
    await insertOAuthExchangeTicketRepo(ctx.db, {
      ticketHash,
      siteAgentId: agentId,
      userId: agentUserId,
      redirectPath: '/account',
      action: 'login',
      provider: 'github',
      expiresAt: Date.now() + 60_000,
    });

    const staleTenant: TenantContext = {
      isSubAgent: true,
      agentId,
      ownerUserId: agentUserId,
      slug: agentSlug,
      brandName: 'W54 Shop',
      brandTagline: null,
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'custom_domain',
      isSuspended: false,
    };

    // 1. 已吊销域名发起核销：必须 403 拒绝且票据未被提前烧毁
    const revokedReq = new Request('https://revoked-oauth-w54.example/api/auth/oauth/exchange', {
      method: 'POST',
    });
    await expect(exchangeOAuthTicket(ctx.env, revokedReq, staleTenant, rawTicket)).rejects.toMatchObject({
      status: 403,
    });

    const [ticketRow] = await ctx.db
      .select({ usedAt: oauthExchangeTickets.usedAt })
      .from(oauthExchangeTickets)
      .where(eq(oauthExchangeTickets.ticketHash, ticketHash));
    expect(ticketRow?.usedAt).toBeNull();

    // 2. 切回本站有效泛子域核销：一次性成功签发会话
    const validReq = new Request(`https://${agentSlug}.shops.w54-oauth.example/api/auth/oauth/exchange`, {
      method: 'POST',
    });
    const okRes = await exchangeOAuthTicket(ctx.env, validReq, staleTenant, rawTicket);
    expect(okRes.ok).toBe(true);
    expect(okRes.token).toBeTruthy();
  });
});
