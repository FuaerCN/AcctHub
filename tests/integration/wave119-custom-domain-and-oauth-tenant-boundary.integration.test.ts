import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, siteSettings, tenantDomains, tenantSsoTickets, users } from '../../worker/db/schema/index';
import { mapAgentRow } from '../../worker/domains/auth/auth.repo';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { issueTenantSsoTicket } from '../../worker/domains/auth/sso.service';
import {
  assertRuntimeOAuthOriginOwned,
  assertValidOAuthCallbackBaseUrl,
} from '../../worker/domains/oauth/oauth.domain-guard';
import * as domainAuthRepo from '../../worker/domains/tenant/domain-auth.repo';
import { adminAuthorizeDomain, deleteAgentDomain } from '../../worker/domains/tenant/domain-auth.service';
import type { TenantContext } from '../../worker/env';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 119：分站自定义域名与 OAuth 租户边界（tenant_domains 优先吊销拦截、SSO 签发目标域复核、set_expiry 预期状态 CAS 与并发主域递补）', () => {
  let ctx: TestAppContext;

  const mainTenant: TenantContext = {
    isSubAgent: false,
    agentId: null,
    ownerUserId: null,
    slug: null,
    brandName: null,
    brandTagline: null,
    supportLabel: null,
    supportUrl: null,
    supportNote: null,
    announcementBanner: null,
    markupPercent: 0,
    commissionRate: 0,
    resolvedVia: 'main',
  };

  beforeEach(async () => {
    ctx = await createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  async function seedAgent(slug: string, email: string) {
    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email,
        displayName: slug,
        passwordHash: 'hash',
        role: 'user',
        status: 'active',
      })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        slug,
        brandName: `${slug} Store`,
        apiKey: `ak_w119_${slug}`,
        status: 'active',
      })
      .returning();
    return { owner, agent };
  }

  it('1. tenant_domains 中被吊销或过期的中性二级域记录严格优先于 neutral_base_domain，阻断 OAuth 回调域名绕过', async () => {
    const { agent } = await seedAgent('alpha', 'w119-alpha@example.com');
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'neutral_base_domain', value: 'stores.example.net' })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: 'stores.example.net' },
      });

    // 未在 tenant_domains 封禁前，专属中性二级域合法
    await expect(
      assertValidOAuthCallbackBaseUrl(ctx.env, ctx.db, agent.id, 'https://alpha.stores.example.net')
    ).resolves.toBeUndefined();

    // 若该域名在 tenant_domains 中存在 revoked 记录，必须按与 tenant.service 一致的优先级立即硬拦截
    await ctx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'alpha.stores.example.net',
      domainType: 'custom',
      isPrimary: 0,
      authMode: 'manual_approval',
      status: 'revoked',
      verificationToken: 'tok-revoked',
      cfHostnameId: '',
      sslStatus: 'revoked',
      errorMessage: '合规吊销',
    });

    await expect(
      assertValidOAuthCallbackBaseUrl(ctx.env, ctx.db, agent.id, 'https://alpha.stores.example.net')
    ).rejects.toThrow('OAuth 回调基础域名必须是当前分站已授权激活的自有独立域名或专属二级域');
    await expect(
      assertRuntimeOAuthOriginOwned(ctx.env, ctx.db, agent.id, 'https://alpha.stores.example.net')
    ).rejects.toThrow('当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站');
  });

  it('2. issueTenantSsoTicket 在分站回退目标域被吊销或命中 CNAME 反溯源域时直接拦截且不落库悬空票据', async () => {
    const { owner, agent } = await seedAgent('bravo', 'w119-bravo@example.com');
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'neutral_base_domain', value: 'shop.example.org' },
        { key: 'saas_cname_target', value: 'shop.example.org' },
      ])
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: 'shop.example.org' },
      });

    const token = await issueAuthSession(
      ctx.db,
      ctx.env,
      {
        id: owner.id,
        role: owner.role,
        siteAgentId: owner.siteAgentId,
        sessionVersion: owner.sessionVersion,
      },
      0
    );
    const req = new Request('https://main.example.com/api/auth/sso/ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });

    await expect(issueTenantSsoTicket(ctx.env, req, mainTenant, '/agent')).rejects.toThrow(
      '当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站'
    );

    const tickets = await ctx.db
      .select({ ticketHash: tenantSsoTickets.ticketHash })
      .from(tenantSsoTickets)
      .where(eq(tenantSsoTickets.targetAgentId, agent.id));
    expect(tickets).toHaveLength(0);
  });

  it('3. adminAuthorizeDomain(set_expiry) 采用预期状态 CAS 防并发审批被倒退覆写，过期时无条件清主域并递补备份域', async () => {
    const { agent } = await seedAgent('charlie', 'w119-charlie@example.com');
    const [pendingDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId: agent.id,
        hostname: 'pending.charlie.example.com',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'pending_review',
        verificationToken: 'tok-p',
        cfHostnameId: '',
        sslStatus: 'manual',
      })
      .returning();

    // 模拟读出 pending_review 后并发被另一管理员批准为 active
    const origFind = domainAuthRepo.findDomainByIdRepo;
    vi.spyOn(domainAuthRepo, 'findDomainByIdRepo').mockImplementationOnce(async (db, id) => {
      const snap = await origFind(db, id);
      await db.update(tenantDomains).set({ status: 'active' }).where(eq(tenantDomains.id, pendingDom.id));
      return snap;
    });

    await expect(
      adminAuthorizeDomain(ctx.env, 1, pendingDom.id, {
        action: 'set_expiry',
        note: '',
        expires_at: '2099-12-31 23:59:59',
      })
    ).rejects.toThrow('该域名已被吊销或已解绑，无法修改授权有效期');

    const stillActive = await ctx.db
      .select({ status: tenantDomains.status })
      .from(tenantDomains)
      .where(eq(tenantDomains.id, pendingDom.id))
      .get();
    expect(stillActive?.status).toBe('active');

    // 再验证：另一活跃域名在读快照时 isPrimary=0，并发升为主域后被 set_expiry 置为已过期 -> 仍清主域并递补 pendingDom
    const [secondDom] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId: agent.id,
        hostname: 'second.charlie.example.com',
        domainType: 'custom',
        isPrimary: 0,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'tok-s',
        cfHostnameId: '',
        sslStatus: 'active',
      })
      .returning();

    vi.spyOn(domainAuthRepo, 'findDomainByIdRepo').mockImplementationOnce(async (db, id) => {
      const snap = await origFind(db, id);
      await db.update(tenantDomains).set({ isPrimary: 1 }).where(eq(tenantDomains.id, secondDom.id));
      return snap;
    });

    await adminAuthorizeDomain(ctx.env, 1, secondDom.id, {
      action: 'set_expiry',
      note: '',
      expires_at: '2020-01-01 00:00:00',
    });

    const [secondAfter, firstAfter] = await Promise.all([
      ctx.db
        .select({ status: tenantDomains.status, isPrimary: tenantDomains.isPrimary })
        .from(tenantDomains)
        .where(eq(tenantDomains.id, secondDom.id))
        .get(),
      ctx.db
        .select({ status: tenantDomains.status, isPrimary: tenantDomains.isPrimary })
        .from(tenantDomains)
        .where(eq(tenantDomains.id, pendingDom.id))
        .get(),
    ]);
    expect(secondAfter).toEqual({ status: 'expired', isPrimary: 0 });
    expect(firstAfter).toEqual({ status: 'active', isPrimary: 1 });
  });

  it('4. revoke 与 deleteAgentDomain 在读快照后发生并发设主域时，仍无条件递补剩余活跃域名为主域', async () => {
    const { owner, agent } = await seedAgent('delta', 'w119-delta@example.com');
    const [domA, domB, domC] = await ctx.db
      .insert(tenantDomains)
      .values([
        {
          agentId: agent.id,
          hostname: 'a.delta.example.com',
          domainType: 'custom',
          isPrimary: 0,
          authMode: 'manual_approval',
          status: 'active',
          verificationToken: 'tok-a',
          cfHostnameId: '',
          sslStatus: 'active',
        },
        {
          agentId: agent.id,
          hostname: 'b.delta.example.com',
          domainType: 'custom',
          isPrimary: 0,
          authMode: 'manual_approval',
          status: 'active',
          verificationToken: 'tok-b',
          cfHostnameId: '',
          sslStatus: 'active',
        },
        {
          agentId: agent.id,
          hostname: 'c.delta.example.com',
          domainType: 'custom',
          isPrimary: 0,
          authMode: 'manual_approval',
          status: 'active',
          verificationToken: 'tok-c',
          cfHostnameId: '',
          sslStatus: 'active',
        },
      ])
      .returning();

    const origFind = domainAuthRepo.findDomainByIdRepo;
    // 场景 A：revoke domC 时，快照中 isPrimary=0，并发被提升为主域 -> revoke 后自动递补 domB
    vi.spyOn(domainAuthRepo, 'findDomainByIdRepo').mockImplementationOnce(async (db, id) => {
      const snap = await origFind(db, id);
      await db.update(tenantDomains).set({ isPrimary: 1 }).where(eq(tenantDomains.id, domC.id));
      return snap;
    });
    await adminAuthorizeDomain(ctx.env, 1, domC.id, { action: 'revoke', note: '合规吊销' });
    const domBAfterRevoke = await ctx.db
      .select({ isPrimary: tenantDomains.isPrimary })
      .from(tenantDomains)
      .where(eq(tenantDomains.id, domB.id))
      .get();
    expect(domBAfterRevoke?.isPrimary).toBe(1);

    // 场景 B：deleteAgentDomain 删除 domB 时，模拟读快照为 isPrimary=0 后实际删除了当前主域 -> 自动递补 domA
    vi.spyOn(domainAuthRepo, 'findDomainByIdRepo').mockImplementationOnce(async (db, id) => {
      const snap = await origFind(db, id);
      return snap ? { ...snap, isPrimary: 0 } : null;
    });
    await deleteAgentDomain(
      ctx.env,
      {
        user: {
          id: owner.id,
          email: owner.email,
          display_name: owner.displayName,
          role: 'user',
          site_agent_id: 0,
          balance: 0,
          promo_balance: 0,
          total_recharged: 0,
        },
        agent: mapAgentRow(agent),
        agentRow: agent,
        tier: null,
        tenant: mainTenant,
      },
      domB.id
    );
    const domAAfterDelete = await ctx.db
      .select({ isPrimary: tenantDomains.isPrimary })
      .from(tenantDomains)
      .where(eq(tenantDomains.id, domA.id))
      .get();
    expect(domAAfterDelete?.isPrimary).toBe(1);
  });
});
