import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminAuditLogs,
  agents,
  categories,
  categoryGroups,
  oauthAuthStates,
  oauthExchangeTickets,
  products,
  userOauthIdentities,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { resolveAdminRouteAuditMeta } from '../../worker/infra/audit';
import { sha256Hex } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 48：管理端 RBAC、OAuth 全生命周期凭证吊销、高敏卡密反查强制审计与安全配置快照加固', () => {
  let ctx: TestAppContext;

  beforeEach(() => {
    ctx = createTestApp();
  });

  afterEach(() => {
    ctx.close();
  });

  async function registerCleanMember(email: string, password = 'MemberPassword123!') {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email, password, display_name: email.split('@')[0] }),
      }
    );
    expect(reg.status).toBe(200);
    // 清理注册沙盒赠送余额与流水以便满足空会员物理删除前提
    await ctx.db.delete(walletTransactions).where(eq(walletTransactions.userId, reg.data.user.id));
    await ctx.db.update(users).set({ balance: 0, promoBalance: 0 }).where(eq(users.id, reg.data.user.id));
    return reg.data;
  }

  async function seedInFlightOAuthArtifacts(userId: number, suffix: string) {
    const rawTicket = `aho_w48_ticket_${suffix}`;
    const ticketHash = await sha256Hex(rawTicket);
    const stateHash = await sha256Hex(`oas_w48_state_${suffix}`);
    const futureMs = Date.now() + 300_000;

    await ctx.db.insert(oauthExchangeTickets).values({
      ticketHash,
      siteAgentId: 0,
      userId,
      redirectPath: '/account',
      action: 'login',
      provider: 'google',
      expiresAt: futureMs,
    });
    await ctx.db.insert(oauthAuthStates).values({
      stateHash,
      provider: 'google',
      siteAgentId: 0,
      returnOrigin: 'https://main.example.test',
      redirectPath: '/account',
      mode: 'bind',
      bindUserId: userId,
      codeVerifier: 'pkce_verifier_w48',
      expiresAt: futureMs,
    });
    return { rawTicket, ticketHash, stateHash };
  }

  it('1. 物理删除空会员原子级联清零 OAuth 身份绑定、在途短票据与绑定 State，杜绝孤儿凭证锁死重注册', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const member = await registerCleanMember('w48-delete-oauth@example.test');
    const userId = member.user.id;

    await ctx.db.insert(userOauthIdentities).values({
      siteAgentId: 0,
      userId,
      provider: 'google',
      providerUserId: 'google-sub-w48-delete-1',
      email: member.user.email,
      nickname: 'W48 OAuth User',
    });
    const { rawTicket } = await seedInFlightOAuthArtifacts(userId, 'delete1');

    const delRes = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/members/${userId}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(delRes.data.ok).toBe(true);

    const [identities, tickets, states] = await Promise.all([
      ctx.db.select().from(userOauthIdentities).where(eq(userOauthIdentities.userId, userId)),
      ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, userId)),
      ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, userId)),
    ]);
    expect(identities).toHaveLength(0);
    expect(tickets).toHaveLength(0);
    expect(states).toHaveLength(0);

    // 已被级联销毁的在途 OAuth 短票据无法核销
    const exchangeRes = await ctx.jsonRequest('/api/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket: rawTicket }),
    });
    expect(exchangeRes.status).toBe(401);
  });

  it('2. 强制下线、拉黑与双通道改密同步原子销毁在途 OAuth 短票据与绑定 State，阻断下线后票据重铸会话', async () => {
    const adminHeaders = await ctx.adminHeaders();

    // 2a. 管理员强制下线 revoke-sessions
    const mRevoke = await registerCleanMember('w48-revoke-oauth@example.test');
    const revokeArtifacts = await seedInFlightOAuthArtifacts(mRevoke.user.id, 'revoke');
    const revokeRes = await ctx.jsonRequest(`/api/admin/members/${mRevoke.user.id}/revoke-sessions`, {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(revokeRes.status).toBe(200);
    expect(
      await ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, mRevoke.user.id))
    ).toHaveLength(0);
    expect(
      await ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, mRevoke.user.id))
    ).toHaveLength(0);
    const exchangeAfterRevoke = await ctx.jsonRequest('/api/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket: revokeArtifacts.rawTicket }),
    });
    expect(exchangeAfterRevoke.status).toBe(401);

    // 2b. 管理员拉黑 member status -> blacklisted
    const mBlack = await registerCleanMember('w48-black-oauth@example.test');
    const blackArtifacts = await seedInFlightOAuthArtifacts(mBlack.user.id, 'black');
    const blackRes = await ctx.jsonRequest(`/api/admin/members/${mBlack.user.id}/status`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'blacklisted', reason: '风控拉黑核验' }),
    });
    expect(blackRes.status).toBe(200);
    expect(
      await ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, mBlack.user.id))
    ).toHaveLength(0);
    expect(
      await ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, mBlack.user.id))
    ).toHaveLength(0);
    const exchangeAfterBlack = await ctx.jsonRequest('/api/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket: blackArtifacts.rawTicket }),
    });
    expect(exchangeAfterBlack.status).toBe(401);

    // 2c. 会员通过 /api/auth/change-password 与 /api/account/password 改密均同步清空 OAuth 票据与绑定 State
    const mPwd = await registerCleanMember('w48-pwd-oauth@example.test', 'OldPass123456!');
    await seedInFlightOAuthArtifacts(mPwd.user.id, 'pwd1');
    const change1 = await ctx.jsonRequest<{ ok: boolean; token: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mPwd.token}` },
      body: JSON.stringify({
        current_password: 'OldPass123456!',
        new_password: 'MidPass123456!',
      }),
    });
    expect(change1.status).toBe(200);
    expect(
      await ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, mPwd.user.id))
    ).toHaveLength(0);
    expect(
      await ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, mPwd.user.id))
    ).toHaveLength(0);

    await seedInFlightOAuthArtifacts(mPwd.user.id, 'pwd2');
    const change2 = await ctx.jsonRequest<{ ok: boolean }>('/api/account/password', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${change1.data.token}` },
      body: JSON.stringify({
        current_password: 'MidPass123456!',
        new_password: 'FinalPass123456!',
      }),
    });
    expect(change2.status).toBe(200);
    expect(
      await ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, mPwd.user.id))
    ).toHaveLength(0);
    expect(
      await ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, mPwd.user.id))
    ).toHaveLength(0);
  });

  it('3. 高敏明文卡密反查 GET /api/admin/cards/lookup 强制入审且严禁落盘查询片段或卡密明文', async () => {
    const adminHeaders = await ctx.adminHeaders();
    expect(resolveAdminRouteAuditMeta('GET', '/api/admin/cards/lookup')).toEqual({
      action: 'cards.lookup',
      targetType: 'cards',
      targetId: '',
    });

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w48-grp', name: 'W48 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w48-cat', name: 'W48 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w48-prod',
        title: 'W48 Secret Card Product',
        memberPrice: 10,
      })
      .returning({ id: products.id });

    const secretCard = 'SECRET-W48-CARD-99887766';
    const importRes = await ctx.jsonRequest(`/api/admin/products/${prod.id}/cards`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ lines: secretCard, spec_id: 'default' }),
    });
    expect(importRes.status).toBe(200);

    const lookupQuery = 'W48-CARD-9988';
    const lookupRes = await ctx.jsonRequest<{ matches: Array<{ card_content: string }> }>(
      `/api/admin/cards/lookup?q=${encodeURIComponent(lookupQuery)}`,
      { headers: adminHeaders }
    );
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.data.matches).toHaveLength(1);
    expect(lookupRes.data.matches[0].card_content).toBe(secretCard);

    const rawRows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'cards.lookup'));
    expect(rawRows).toHaveLength(1);
    expect(rawRows[0].targetType).toBe('cards');
    expect(rawRows[0].targetId).toBe('');
    const serializedRaw = JSON.stringify(rawRows[0]);
    expect(serializedRaw).not.toContain(lookupQuery);
    expect(serializedRaw).not.toContain(secretCard);

    const auditApi = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetType: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=cards.lookup', { headers: adminHeaders });
    expect(auditApi.status).toBe(200);
    expect(auditApi.data.logs).toHaveLength(1);
    expect(JSON.parse(auditApi.data.logs[0].afterJson)).toEqual({
      matched_count: 1,
      query_length: lookupQuery.length,
    });

    const csvRes = await ctx.request('/api/admin/audit-logs/csv?action=cards.lookup', {
      headers: adminHeaders,
    });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('cards.lookup');
    expect(csvText).toContain('matched_count');
    expect(csvText).not.toContain(lookupQuery);
    expect(csvText).not.toContain(secretCard);
  });

  it('4. OAuth/邮件凭证与代理权限变更写入可检索安全快照，严禁密钥明文落盘或泄露', async () => {
    const adminHeaders = await ctx.adminHeaders();

    // 4a. PUT /api/admin/oauth/config
    const oauthSecret = 'GOCSPX-SUPER-SECRET-W48-NEVER-LOG';
    const oauthClientId = 'w48-google-client-id-12345';
    const oauthRes = await ctx.jsonRequest('/api/admin/oauth/config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        callback_base_url: '',
        providers: {
          google: {
            enabled: true,
            client_id: oauthClientId,
            client_secret: oauthSecret,
          },
        },
      }),
    });
    expect(oauthRes.status).toBe(200);

    // 4b. PUT /api/admin/mail-config
    const mailApiKey = 're_W48_TOP_SECRET_MAIL_KEY_9999';
    const mailRes = await ctx.jsonRequest('/api/admin/mail-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        provider: 'resend',
        from_email: 'noreply@example.test',
        api_key: mailApiKey,
      }),
    });
    expect(mailRes.status).toBe(200);

    // 4c. PUT /api/admin/agents/:id
    const agentOwner = await registerCleanMember('w48-agent-owner@example.test');
    const [agentRow] = await ctx.db
      .insert(agents)
      .values({
        userId: agentOwner.user.id,
        slug: 'w48-audit-agent',
        brandName: 'W48 Audit Store',
        apiKey: 'w48-audit-key-uuid',
        status: 'active',
      })
      .returning({ id: agents.id });
    const agentRes = await ctx.jsonRequest(`/api/admin/agents/${agentRow.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        status: 'suspended',
        allow_private_products_override: 0,
      }),
    });
    expect(agentRes.status).toBe(200);

    // 校验 3 类审计快照均可被 /api/admin/audit-logs 检索，且原始库与接口均零密钥泄露
    const allLogs = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?limit=50', { headers: adminHeaders });
    expect(allLogs.status).toBe(200);

    const oauthLog = allLogs.data.logs.find((l) => l.action === 'oauth.update.config');
    expect(oauthLog).toBeDefined();
    expect(JSON.parse(oauthLog?.afterJson || '{}')).toEqual({
      callback_base_url_configured: false,
      enabled_providers: ['google'],
      credentials_updated: true,
    });

    const mailLog = allLogs.data.logs.find((l) => l.action === 'mail-config.update');
    expect(mailLog).toBeDefined();
    expect(JSON.parse(mailLog?.afterJson || '{}')).toEqual({
      provider: 'resend',
      enabled: true,
      credentials_updated: true,
    });

    const agentLog = allLogs.data.logs.find(
      (l) => l.action === 'agents.update' && l.targetId === String(agentRow.id)
    );
    expect(agentLog).toBeDefined();
    expect(JSON.parse(agentLog?.afterJson || '{}')).toEqual({
      status: 'suspended',
      allow_private_products_override: 0,
    });

    const rawAll = JSON.stringify(await ctx.db.select().from(adminAuditLogs));
    expect(rawAll).not.toContain(oauthSecret);
    expect(rawAll).not.toContain(oauthClientId);
    expect(rawAll).not.toContain(mailApiKey);
  });
});
