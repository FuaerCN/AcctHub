import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  products,
  siteSettings,
  users,
} from '../../worker/db/schema/index';
import { updateAdminPaymentPlugin } from '../../worker/domains/admin/admin.support.service';
import { MAIN_DOWNLINE_POPUP_HISTORY_KEY } from '../../worker/domains/agent/downline-popup-history.repo';
import { generateCurrentTotpCode } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('管理端 Zod 校验与前端向后兼容集成测试', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setupApp(): TestAppContext {
    const ctx = createTestApp();
    cleanups.push(() => ctx.close());
    return ctx;
  }

  it('POST/PUT /api/admin/products 兼容 EditableProduct 草稿、纯中文名生成兜底 slug、局部更新与非法参数 400', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'test-grp', name: '测试大类', sortOrder: 1, isActive: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'test-cat', name: '测试分类', sortOrder: 1, isActive: 1 })
      .returning({ id: categories.id });

    // 1) 前端 EditableProduct 形态：包含 id: null、空数值字符串 ''、非 ASCII 名称、未知透传字段
    const createDraftRes = await ctx.jsonRequest<{ ok: boolean; id: number }>('/api/admin/products', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: null,
        category_id: cat.id,
        slug: '',
        title: '纯中文会员月卡',
        base_price: 29.9,
        original_price: '',
        cost_price: '',
        flash_sale_price: '',
        group_buy_price: '',
        member_price: '',
        delivery_type: 'auto',
        available_cards: 0,
      }),
    });
    expect(createDraftRes.status).toBe(200);
    expect(createDraftRes.data.ok).toBe(true);
    const createdId = createDraftRes.data.id;

    const [createdRow] = await ctx.db.select().from(products).where(eq(products.id, createdId)).limit(1);
    expect(createdRow?.slug).toMatch(/^prod-\d+$/);
    expect(createdRow?.originalPrice).toBeNull();

    // 2) 局部 PUT 更新（仅切换 is_active）
    const patchRes = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/products/${createdId}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ is_active: false }),
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.data.ok).toBe(true);

    const [patchedRow] = await ctx.db.select().from(products).where(eq(products.id, createdId)).limit(1);
    expect(patchedRow?.isActive).toBe(0);
    expect(patchedRow?.title).toBe('纯中文会员月卡');

    // 3) 非法价格返回 400
    const badPriceRes = await ctx.jsonRequest<{ code: string }>('/api/admin/products', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        category_id: cat.id,
        title: '非法负价商品',
        base_price: -5,
      }),
    });
    expect(badPriceRes.status).toBe(400);
    expect(badPriceRes.data.code).toBe('VALIDATION_ERROR');
  });

  it('PUT /api/admin/settings 静默忽略敏感系统键且不破坏正常配置保存', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();

    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'system_initialized', value: '1' },
        { key: 'saas_cname_target', value: 'edge.trusted.example.com' },
        { key: 'private_product_platform_fee_pct', value: '5' },
      ])
      .onConflictDoNothing();

    const res = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        site_brand_name: '合规新品牌',
        system_initialized: '0',
        saas_cname_target: 'evil.attacker.example.com',
        private_product_platform_fee_pct: '0',
        cf_saas_api_token: 'tampered',
        setup_token: 'tampered',
      }),
    });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);

    const rows = await ctx.db.select().from(siteSettings);
    const map = new Map(rows.map((r) => [r.key, r.value]));
    expect(map.get('site_brand_name')).toBe('合规新品牌');
    expect(map.get('system_initialized')).toBe('1');
    expect(map.get('saas_cname_target')).toBe('edge.trusted.example.com');
    expect(map.get('private_product_platform_fee_pct')).toBe('5');
    expect(map.has('cf_saas_api_token')).toBe(false);
    expect(map.has('setup_token')).toBe(false);
  });

  it('PUT /api/admin/agents/:id、PUT /api/admin/mail-config、优惠券/CDK/通知/支付插件校验完整生效', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();

    // 1) 更新不存在代理返回 404；代理存在时不存在的 tier_id 返回 400
    const missingAgent = await ctx.jsonRequest<{ code: string }>('/api/admin/agents/99999', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'active' }),
    });
    expect(missingAgent.status).toBe(404);

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: 1,
        slug: 'valid-agent',
        brandName: '测试代理',
        apiKey: 'ak-valid-agent-001',
        status: 'active',
        commissionRate: 0.1,
        markupPercent: 0,
      })
      .returning({ id: agents.id });

    const invalidTierRes = await ctx.jsonRequest<{ code: string }>(`/api/admin/agents/${agent.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ tier_id: 987654 }),
    });
    expect(invalidTierRes.status).toBe(400);

    const badCommissionRes = await ctx.jsonRequest<{ code: string }>(`/api/admin/agents/${agent.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ commission_rate: 0.95 }),
    });
    expect(badCommissionRes.status).toBe(400);

    // 2) PUT /api/admin/mail-config 保存订单邮件自定义模板并回读验证
    const saveMailRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/mail-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        auto_send_order: true,
        provider: 'resend',
        from_name: '测试发卡台',
        from_email: 'noreply@example.com',
        order_email_subject_tpl: '【自定义】订单 {{order_no}}',
        order_email_body_tpl: '感谢购买 {{product_name}}，凭证：{{credentials}}',
      }),
    });
    expect(saveMailRes.status).toBe(200);

    const getMailRes = await ctx.jsonRequest<{
      config: { order_email_subject_tpl: string; order_email_body_tpl: string };
    }>('/api/admin/mail-config', { headers: adminHeaders });
    expect(getMailRes.status).toBe(200);
    expect(getMailRes.data.config.order_email_subject_tpl).toBe('【自定义】订单 {{order_no}}');
    expect(getMailRes.data.config.order_email_body_tpl).toBe(
      '感谢购买 {{product_name}}，凭证：{{credentials}}'
    );

    // 3) POST /api/admin/coupons 省略 code 自动生成
    const couponRes = await ctx.jsonRequest<{ ok: boolean; code: string }>('/api/admin/coupons', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ discount_type: 'fixed', discount_value: 5 }),
    });
    expect(couponRes.status).toBe(200);
    expect(couponRes.data.ok).toBe(true);
    expect(couponRes.data.code.length).toBeGreaterThanOrEqual(4);

    // 4) POST /api/admin/cdks/generate 合法生成 + 越界拦截
    const cdkOk = await ctx.jsonRequest<{ ok: boolean; generated: string[]; count: number }>(
      '/api/admin/cdks/generate',
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ amount: 50, count: 2, batch_note: '测试批次' }),
      }
    );
    expect(cdkOk.status).toBe(200);
    expect(cdkOk.data.generated.length).toBe(2);
    expect(cdkOk.data.count).toBe(2);

    const cdkBad = await ctx.jsonRequest<{ code: string }>('/api/admin/cdks/generate', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 0, count: 99 }),
    });
    expect(cdkBad.status).toBe(400);

    // 5) PUT /api/admin/notify-config 拦截 SSRF webhook_url
    const ssrfNotifyRes = await ctx.jsonRequest<{ code: string }>('/api/admin/notify-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ webhook_url: 'http://[::ffff:127.0.0.1]/hook' }),
    });
    expect(ssrfNotifyRes.status).toBe(400);

    // 6) PUT /api/admin/payment-plugins/:id 非法枚举 400；Service 层遇到未知插件 ID 抛出 NOT_FOUND
    const badPluginRes = await ctx.jsonRequest<{ code: string }>(
      '/api/admin/payment-plugins/unknown_gateway',
      {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ enabled: true }),
      }
    );
    expect(badPluginRes.status).toBe(400);

    await expect(
      updateAdminPaymentPlugin(ctx.env, 'nonexistent_plugin', { enabled: false })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('PUT /api/admin/settings 禁止覆写 admin_totp_last_step: 防重放步长且同码重放登录仍返回 401', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();
    const adminEmail = 'test-operator@example.test';
    const adminPassword = 'FixtureAdminPassword123!';

    const [adminRow] = await ctx.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, adminEmail))
      .limit(1);
    expect(adminRow).toBeTruthy();
    const adminId = adminRow.id;
    const stepKey = `admin_totp_last_step:${adminId}`;

    // 1. 启用管理员 2FA 并用当前步长 TOTP 码首次登录成功
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(setupRes.status).toBe(200);
    const totpCode = await generateCurrentTotpCode(setupRes.data.secret);

    const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret: setupRes.data.secret, code: totpCode }),
    });
    expect(enableRes.status).toBe(200);

    const firstLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: adminEmail, password: adminPassword, totp_code: totpCode }),
    });
    expect(firstLogin.status).toBe(200);

    const [beforeStepRow] = await ctx.db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, stepKey))
      .limit(1);
    expect(beforeStepRow).toBeTruthy();
    const recordedStep = beforeStepRow?.value;

    // 2. 尝试通过 PUT /api/admin/settings 覆写 admin_totp_last_step:<id> 为 -1
    const tamperRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        [stepKey]: '-1',
        admin_totp_tamper: 'evil',
      }),
    });
    expect(tamperRes.status).toBe(200);

    const [afterStepRow] = await ctx.db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, stepKey))
      .limit(1);
    expect(afterStepRow?.value).toBe(recordedStep);
    expect(afterStepRow?.value).not.toBe('-1');

    const [tamperExtraRow] = await ctx.db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, 'admin_totp_tamper'))
      .limit(1);
    expect(tamperExtraRow).toBeUndefined();

    // 3. 同一 TOTP 码重放登录仍然返回 401
    const replayLogin = await ctx.jsonRequest<{ code: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: adminEmail, password: adminPassword, totp_code: totpCode }),
    });
    expect(replayLogin.status).toBe(401);
  });

  it('PUT /api/admin/settings 归一化空白与大小写键，拦截大写/带空格敏感系统键', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();

    await ctx.db
      .insert(siteSettings)
      .values([{ key: 'system_initialized', value: '1' }])
      .onConflictDoNothing();

    const res = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        ' ADMIN_TOTP_LAST_STEP:1 ': '-1',
        CF_SAAS_API_TOKEN: 'leaked-token',
        System_Initialized: '0',
        '  Brand_Tagline  ': '规范化测试副标题',
      }),
    });
    expect(res.status).toBe(200);

    const rows = await ctx.db.select().from(siteSettings);
    const map = new Map(rows.map((r) => [r.key, r.value]));
    expect(map.get('system_initialized')).toBe('1');
    expect(map.get('brand_tagline')).toBe('规范化测试副标题');
    expect(map.has('ADMIN_TOTP_LAST_STEP:1')).toBe(false);
    expect(map.has(' ADMIN_TOTP_LAST_STEP:1 ')).toBe(false);
    expect(map.has('admin_totp_last_step:1')).toBe(false);
    expect(map.has('CF_SAAS_API_TOKEN')).toBe(false);
    expect(map.has('cf_saas_api_token')).toBe(false);
    expect(map.has('System_Initialized')).toBe(false);
  });

  it('PUT /api/admin/settings 对齐归一化键处理 downline_popup_version 历史记录写入且同版本不重复追加', async () => {
    const ctx = setupApp();
    const adminHeaders = await ctx.adminHeaders();

    const firstRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        ' DOWNLINE_POPUP_VERSION ': '2026.11.30-v1',
        Downline_Popup_Enabled: 'true',
        ' downline_popup_frequency ': 'always',
        'Downline_Popup_Title ': ' 规范化弹窗通知 ',
        DOWNLINE_POPUP_CONTENT: '请代理伙伴核对最新通道费率',
      }),
    });
    expect(firstRes.status).toBe(200);

    const rows = await ctx.db.select().from(siteSettings);
    const map = new Map(rows.map((r) => [r.key, r.value]));
    expect(map.get('downline_popup_version')).toBe('2026.11.30-v1');
    expect(map.get('downline_popup_enabled')).toBe('true');

    const historyRaw = map.get(MAIN_DOWNLINE_POPUP_HISTORY_KEY);
    expect(historyRaw).toBeTruthy();
    const historyList = JSON.parse(historyRaw || '[]') as Array<{
      version: string;
      enabled: boolean;
      frequency: string;
      title: string;
      content: string;
    }>;
    expect(historyList).toHaveLength(1);
    expect(historyList[0]).toMatchObject({
      version: '2026.11.30-v1',
      enabled: true,
      frequency: 'always',
      title: '规范化弹窗通知',
      content: '请代理伙伴核对最新通道费率',
    });

    // 同版本号（即使混合大小写与空格）再次提交不得重复追加历史记录
    const secondRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        downline_popup_version: '2026.11.30-v1',
        downline_popup_enabled: 'true',
        downline_popup_title: '规范化弹窗通知',
      }),
    });
    expect(secondRes.status).toBe(200);
    const [afterHistoryRow] = await ctx.db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, MAIN_DOWNLINE_POPUP_HISTORY_KEY))
      .limit(1);
    const afterHistoryList = JSON.parse(afterHistoryRow?.value || '[]') as unknown[];
    expect(afterHistoryList).toHaveLength(1);
  });
});
