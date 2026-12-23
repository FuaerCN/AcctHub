import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditLogs,
  affiliateLedgers,
  agents,
  agentTiers,
  categories,
  categoryGroups,
  emailDeliveryLogs,
  orders,
  outboundWebhooks,
  productCards,
  products,
  productUpstreamBindings,
  siteMailConfigs,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
  userTotpVault,
} from '../../worker/db/schema/index';
import {
  ensureUserReferralCode,
  updateSiteAffiliateConfig,
} from '../../worker/domains/account/affiliate.service';
import {
  exportAvailableProductCardsTxt,
  lookupAdminCardsByContent,
  manualConfirmAdminOrder,
} from '../../worker/domains/admin/admin.orders-cards.service';
import {
  getAdminMailConfig,
  updateAdminNotifyConfig,
} from '../../worker/domains/admin/admin.support.service';
import { manualFulfillLocalOrder } from '../../worker/domains/upstream/upstream.ops.service';
import {
  procureAfterSaleReplacementForTicket,
  sendReplacementMail,
} from '../../worker/domains/upstream/upstream.replacement.service';
import {
  computeWebhookHmacHex,
  resetInboundWebhookReplayCacheForTest,
} from '../../worker/domains/webhooks/webhooks.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { rekeyStoredCredentials } from '../../worker/infra/credential-rekey';
import {
  outboundWebhookSecretScope,
  readScopedVaultCredential,
  sealScopedVaultCredential,
  siteMailApiKeyScope,
  userTotpVaultScope,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { isMailConfigAutoDeliveryReady, saveSiteMailConfig, sendSiteEmail } from '../../worker/infra/mail';
import { dispatchOpsNotification, getOpsNotifyConfig } from '../../worker/infra/notify';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 17：售后工单质保换卡、人工发货凭证密封存储、多渠道通知中心与前端剩余管理分栏拆包集成验证', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };
  let catId: number;
  let mainWarrantyProdId: number;
  let noWarrantyProdId: number;
  let manualProdId: number;
  let agentId: number;
  let agentUserId: number;
  let privateProdId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetInboundWebhookReplayCacheForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w17-grp', name: 'Wave17 分组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w17-cat', name: 'Wave17 分类', sortOrder: 1 })
      .returning();
    catId = cat.id;

    const [warrantyProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'w17-warranty-prod',
        title: 'Wave17 质保直采商品',
        basePrice: 80,
        costPrice: 30,
        stockMode: 'cards',
        warrantyType: 'days',
        warrantyDays: 15,
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 80 }]),
        isActive: 1,
      })
      .returning();
    mainWarrantyProdId = warrantyProd.id;

    const [noneProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'w17-none-warranty',
        title: 'Wave17 无质保商品',
        basePrice: 50,
        costPrice: 20,
        stockMode: 'cards',
        warrantyType: 'none',
        warrantyDays: 0,
        specsJson: JSON.stringify([{ id: 'default', name: '一次性卡', price: 50 }]),
        isActive: 1,
      })
      .returning();
    noWarrantyProdId = noneProd.id;

    const [manProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'w17-manual-prod',
        title: 'Wave17 人工代充商品',
        basePrice: 120,
        costPrice: 60,
        stockMode: 'manual',
        manualStock: 20,
        deliveryType: 'manual',
        specsJson: JSON.stringify([{ id: 'default', name: '人工开通', price: 120 }]),
        isActive: 1,
      })
      .returning();
    manualProdId = manProd.id;

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w17_saas',
        name: 'Wave17 私有分站等级',
        levelRank: 1,
        minRecharge: 0,
        discountRate: 0.8,
        allowOwnPayment: 1,
        allowPrivateProducts: 1,
      })
      .returning();

    const [agUser] = await ctx.db
      .insert(users)
      .values({
        email: 'w17-agent@example.test',
        displayName: 'W17分站长',
        passwordHash: await hashPassword('AgentPass123!'),
        role: 'agent',
        balance: 500,
      })
      .returning();
    agentUserId = agUser.id;

    const [ag] = await ctx.db
      .insert(agents)
      .values({
        userId: agUser.id,
        tierId: tier.id,
        slug: 'w17store',
        brandName: 'W17 旗舰分站',
        apiKey: 'ak_live_w17****',
        allowOwnPaymentOverride: 1,
        allowPrivateProductsOverride: 1,
        status: 'active',
      })
      .returning();
    agentId = ag.id;

    const [privProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: agentId,
        productSource: 'tenant_private',
        slug: 'w17-priv-prod',
        title: '分站私有独享号',
        basePrice: 99,
        costPrice: 40,
        stockMode: 'cards',
        warrantyType: 'days',
        warrantyDays: 7,
        specsJson: JSON.stringify([{ id: 'default', name: '私有月卡', price: 99 }]),
        isActive: 1,
      })
      .returning();
    privateProdId = privProd.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. 售后工单与质保换卡：主站 agentId=0 建单兼顾防重复活跃售后单、双工单并发换卡原子 SQL 唯一放行、商品无质保回退与分站私品隔离', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w17-buyer@example.test',
        displayName: 'W17买家',
        passwordHash: await hashPassword('BuyerPass123!'),
        role: 'user',
      })
      .returning();
    const buyerLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'w17-buyer@example.test', password: 'BuyerPass123!' }),
    });
    const buyerAuth = { Authorization: `Bearer ${buyerLogin.data.token}` };

    // 主站订单 agentId = 0（非 NULL）须允许会员正常发起售后工单，且同一订单重复提交第 2 张活跃 after_sale 工单返回 409
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-MAIN0',
      publicOrderNo: 'ORD-W17-MAIN0',
      userId: buyer.id,
      agentId: 0,
      contactEmail: buyer.email,
      productId: mainWarrantyProdId,
      productTitle: 'Wave17 质保直采商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'INIT-CARD-001',
      warrantyType: 'days',
      warrantyDays: 15,
    });

    const tk1Res = await ctx.jsonRequest<{ id: number; ticket_no: string }>('/api/account/tickets', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W17-MAIN0',
        category: 'after_sale',
        subject: '首次登录提示异常申请换新',
        content: '账号无法正常进入工作区，请协助质保换新。',
      }),
    });
    expect(tk1Res.status).toBe(200);

    const tkDupRes = await ctx.jsonRequest<{ error: { message: string } }>('/api/account/tickets', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        order_no: 'ORD-W17-MAIN0',
        category: 'after_sale',
        subject: '重复刷售后工单',
        content: '尝试并发开启第二张活跃售后工单。',
      }),
    });
    expect(tkDupRes.status).toBe(409);

    // 双工单（历史多工单或已结单后新建工单）对 quantity=1 订单并发调用 procureAfterSaleReplacementForTicket：原子 SQL 仅放行 1 次上游采购
    await ctx.db.insert(upstreamSources).values({
      id: 170,
      name: 'W17上游源',
      baseUrl: 'https://up-w17.example.test',
      adapterType: 'accthub_v1',
    });
    await ctx.db.insert(productUpstreamBindings).values([
      {
        productId: mainWarrantyProdId,
        specId: 'default',
        sourceId: 170,
        upstreamItemId: 'UP-ITEM-170',
        cachedStock: 20,
        cachedCost: 25,
      },
      {
        productId: noWarrantyProdId,
        specId: 'default',
        sourceId: 170,
        upstreamItemId: 'UP-ITEM-NONE',
        cachedStock: 20,
        cachedCost: 15,
      },
      {
        productId: privateProdId,
        specId: 'default',
        sourceId: 170,
        upstreamItemId: 'UP-ITEM-PRIV',
        cachedStock: 20,
        cachedCost: 15,
      },
    ]);

    const [tkRace2] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W17-RACE2',
        userId: buyer.id,
        orderNo: 'ORD-W17-MAIN0',
        contactEmail: buyer.email,
        category: 'after_sale',
        subject: '并发换卡竞争工单',
        status: 'open',
      })
      .returning();

    await saveSiteMailConfig(ctx.env, 0, {
      enabled: true,
      auto_send_order: true,
      provider: 'resend',
      from_email: 'noreply@accthub.test',
      api_key: 're_w17_key_12345',
    });

    let upstreamCalls = 0;
    const mailBodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('up-w17.example.test')) {
          upstreamCalls += 1;
          return Response.json({
            order_no: `UP-W17-${upstreamCalls}`,
            status: 'delivered',
            cards: [`REPLACED-CARD-${upstreamCalls}`],
            actual_cost: 25,
          });
        }
        mailBodies.push(String(init?.body || ''));
        return Response.json({ id: 'mail-ok' });
      })
    );

    // 同步验证：空 originUrl（模拟 Cron 轮询交付）发送换卡邮件时不注入非法相对路径 '/orders'
    const raceOutcomes = await Promise.allSettled([
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: tk1Res.data.id,
        originUrl: '',
      }),
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: tkRace2.id,
        originUrl: '',
      }),
    ]);
    const fulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
    const rejected = raceOutcomes.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(upstreamCalls).toBe(1);

    const replacementRows = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.replacementOrderNo, 'ORD-W17-MAIN0'));
    expect(replacementRows).toHaveLength(1);
    expect(replacementRows[0]?.replacementMailStatus).toBe('sent');
    expect(mailBodies).toHaveLength(1);
    expect(mailBodies[0]).not.toContain('href="/orders"');
    const idempotentMailRes = await sendReplacementMail(
      ctx.env,
      replacementRows[0]?.replacementTicketId as number,
      '',
      true
    );
    expect(idempotentMailRes.mailStatus).toBe('sent');

    // 订单行 warrantyType 为空时须回退至商品表 warrantyType='none' 并拦截换卡（拒绝默认放宽为 30 天全周期质保）
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-NOWARRANTY',
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: noWarrantyProdId,
      productTitle: 'Wave17 无质保商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'ONCE-CARD-01',
      warrantyType: '',
      warrantyDays: 0,
    });
    const [tkNoWar] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W17-NOWAR',
        userId: buyer.id,
        orderNo: 'ORD-W17-NOWARRANTY',
        contactEmail: buyer.email,
        category: 'after_sale',
        subject: '无质保商品试图换卡',
        status: 'open',
      })
      .returning();
    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: tkNoWar.id,
        originUrl: 'https://shop.example.test',
      })
    ).rejects.toThrow(/不具备换新资格/);

    // 分站私有商品订单严禁通过主站上游换卡扣平台采购成本
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-PRIV-REP',
      userId: buyer.id,
      agentId,
      productOwnerAgentId: agentId,
      contactEmail: buyer.email,
      productId: privateProdId,
      productTitle: '分站私有独享号',
      specId: 'default',
      quantity: 1,
      unitPrice: 99,
      totalAmount: 99,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'delivered',
      deliveredPayload: 'PRIV-CARD-01',
      warrantyType: 'days',
      warrantyDays: 7,
    });
    const [tkPriv] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W17-PRIV',
        userId: buyer.id,
        siteAgentId: agentId,
        orderNo: 'ORD-W17-PRIV-REP',
        contactEmail: buyer.email,
        category: 'after_sale',
        subject: '升级至总控的分站私品工单',
        status: 'escalated',
        escalatedToAdmin: 1,
      })
      .returning();
    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: tkPriv.id,
        originUrl: 'https://shop.example.test',
      })
    ).rejects.toThrow(/分站私有商品/);
  });

  it('2. 凭证按域绑定 AAD 防跨租户移植、全表密钥轮换（含 outboundWebhooks）、分站私有卡密硬隔离与 >15 张 D1 参数上限批量导卡', async () => {
    // Scoped AES-256-GCM AAD 阻断跨租户 / 跨用途密文移植，同时兼容轮换前旧版 vault 密文读取
    const agentMailCipher = await sealScopedVaultCredential(
      ctx.env,
      siteMailApiKeyScope(agentId),
      're_agent_private_mail_key'
    );
    expect(await readScopedVaultCredential(ctx.env, agentMailCipher, siteMailApiKeyScope(agentId))).toBe(
      're_agent_private_mail_key'
    );
    await expect(
      readScopedVaultCredential(ctx.env, agentMailCipher, siteMailApiKeyScope(0))
    ).rejects.toThrow();
    await expect(
      readScopedVaultCredential(ctx.env, agentMailCipher, userTotpVaultScope(agentUserId))
    ).rejects.toThrow();

    // 旧版 'vault' AAD 密文在轮换前可平滑读取，轮换后自动升级为强作用域 AAD + 新密钥版本 k2
    const legacyWebhookCipher = await encryptSecret(ctx.env, 'whsec_legacy_before_rekey', 'vault');
    const [whRow] = await ctx.db
      .insert(outboundWebhooks)
      .values({
        ownerAgentId: 0,
        name: 'W17 ERP Webhook',
        url: 'https://erp.example.test/hook',
        secretEnc: legacyWebhookCipher,
        eventsJson: JSON.stringify(['order.delivered']),
        enabled: 1,
      })
      .returning();

    const legacyTotpCipher = await encryptSecret(ctx.env, 'JBSWY3DPEHPK3PXP', 'vault');
    const [totpRow] = await ctx.db
      .insert(userTotpVault)
      .values({
        userId: agentUserId,
        issuer: 'GitHub 2FA',
        accountName: 'w17-agent',
        encryptedSecret: legacyTotpCipher,
      })
      .returning();

    await saveSiteMailConfig(ctx.env, agentId, {
      enabled: true,
      provider: 'resend',
      from_email: 'mail@w17store.test',
      api_key: 're_tenant_secret_key',
    });

    const k2Raw = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, idx) => idx + 65)));
    const rotatedEnv = {
      ...ctx.env,
      DATA_ENCRYPTION_KEYS: JSON.stringify({
        active: 'k2',
        keys: {
          dev: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
          k2: k2Raw,
        },
      }),
    };
    const rekeyReport = await rekeyStoredCredentials(rotatedEnv, 50);
    expect(rekeyReport.failed).toBe(0);
    expect(rekeyReport.updated).toBeGreaterThanOrEqual(3);

    const [whAfter] = await ctx.db.select().from(outboundWebhooks).where(eq(outboundWebhooks.id, whRow.id));
    expect(whAfter.secretEnc.startsWith('v3.k2.')).toBe(true);
    expect(
      await readScopedVaultCredential(rotatedEnv, whAfter.secretEnc, outboundWebhookSecretScope(0))
    ).toBe('whsec_legacy_before_rekey');
    // 升级为强作用域 AAD 后，用旧 'vault' 或其他租户作用域均无法解密
    await expect(
      readScopedVaultCredential(rotatedEnv, whAfter.secretEnc, outboundWebhookSecretScope(agentId))
    ).rejects.toThrow();

    const [totpAfter] = await ctx.db.select().from(userTotpVault).where(eq(userTotpVault.id, totpRow.id));
    expect(totpAfter.encryptedSecret.startsWith('v3.k2.')).toBe(true);
    expect(
      await readScopedVaultCredential(rotatedEnv, totpAfter.encryptedSecret, userTotpVaultScope(agentUserId))
    ).toBe('JBSWY3DPEHPK3PXP');

    const [mailAfter] = await ctx.db
      .select()
      .from(siteMailConfigs)
      .where(eq(siteMailConfigs.ownerAgentId, agentId));
    expect(mailAfter.apiKeyEncrypted.startsWith('v3.k2.')).toBe(true);

    // 分站单批导入 25 张私有卡密（突破旧版 100 行×7 列 = 700 参数 D1 上限）+ 样本卡密拦截 + 主站反查/导出严格隔离
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });
    const tenantLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'w17-agent@example.test', password: 'AgentPass123!' }),
    });
    expect(tenantLogin.status).toBe(200);
    const tenantAgentAuth = { Authorization: `Bearer ${tenantLogin.data.token}` };

    const sampleImport = await ctx.jsonRequest(
      `http://w17store.localhost/api/agent/private-products/${privateProdId}/cards`,
      {
        method: 'POST',
        headers: tenantAgentAuth,
        body: JSON.stringify({
          spec_id: 'default',
          lines: 'vip.demo1@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP',
        }),
      }
    );
    expect(sampleImport.status).toBe(400);

    const twentyFiveCards = Array.from(
      { length: 25 },
      (_, idx) => `AGENT-PRIV-SECRET-${String(idx + 1).padStart(2, '0')}`
    ).join('\n');
    const privImport = await ctx.jsonRequest<{ imported: number }>(
      `http://w17store.localhost/api/agent/private-products/${privateProdId}/cards`,
      {
        method: 'POST',
        headers: tenantAgentAuth,
        body: JSON.stringify({ spec_id: 'default', lines: twentyFiveCards }),
      }
    );
    expect(privImport.status).toBe(201);
    expect(privImport.data.imported).toBe(25);

    const privCardsInDb = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, privateProdId));
    expect(privCardsInDb).toHaveLength(25);
    expect(privCardsInDb.every((c) => Boolean(c.credentialFingerprint))).toBe(true);

    // 主站管理员反查与 TXT 导出均不得触达分站私有未售卡密（ownerAgentId > 0）
    const lookupPriv = await lookupAdminCardsByContent(ctx.env, 'AGENT-PRIV-SECRET-01');
    expect(lookupPriv.matches).toHaveLength(0);
    await expect(exportAvailableProductCardsTxt(ctx.env, privateProdId)).rejects.toThrow(/商品不存在/);
  });

  it('3. 人工发货与上游补发加固：空凭证拦截、分站私品越权阻断、非负成本/样本卡密/件数下界校验与不可变审计日志', async () => {
    const actor = {
      actorUserId: 1,
      actorEmail: 'test-operator@example.test',
      actorRole: 'admin',
      ip: '203.0.113.10',
    };

    // delivery_type='manual' 人工商品未传 manual_payload 时严禁空凭证直接置为 delivered
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-MANUAL-EMPTY',
      contactEmail: 'manual-buyer@example.test',
      productId: manualProdId,
      productTitle: 'Wave17 人工代充商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'paid',
    });
    await expect(
      manualConfirmAdminOrder(ctx.env, actor, 'ORD-W17-MANUAL-EMPTY', 'https://shop.example.test', {
        manual_payload: '   ',
        note: '',
      })
    ).rejects.toThrow(/交付凭证内容/);

    // 填写合法真实凭证后成功密封交付
    const okManual = await manualConfirmAdminOrder(
      ctx.env,
      actor,
      'ORD-W17-MANUAL-EMPTY',
      'https://shop.example.test',
      { manual_payload: 'MANUAL-REAL-ACCOUNT-001----StrongPass#9', note: '' }
    );
    expect(okManual.status).toBe('delivered');
    const [manualSaved] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'ORD-W17-MANUAL-EMPTY'));
    expect(manualSaved.deliveredPayload.startsWith('v3.')).toBe(true);

    // 分站私有商品订单禁止主站 manualConfirmAdminOrder 与 manualFulfillLocalOrder 越权介入
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-PRIV-MANUAL',
      agentId,
      productOwnerAgentId: agentId,
      contactEmail: 'priv-buyer@example.test',
      productId: privateProdId,
      productTitle: '分站私有独享号',
      specId: 'default',
      quantity: 1,
      unitPrice: 99,
      totalAmount: 99,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'fulfillment_failed',
    });
    await expect(
      manualConfirmAdminOrder(ctx.env, actor, 'ORD-W17-PRIV-MANUAL', 'https://shop.example.test', {
        manual_payload: 'OVERRIDE-ATTEMPT',
        note: '',
      })
    ).rejects.toThrow(/分站私有商品/);
    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        'ORD-W17-PRIV-MANUAL',
        { cards_text: 'OVERRIDE-ATTEMPT', upstream_cost: 10 },
        'https://shop.example.test',
        actor
      )
    ).rejects.toThrow(/分站私有商品/);

    // 上游异常订单人工补发：拒绝负数成本、内置演示卡密、少于购买件数；合法补发后落盘 order.upstream_manual_fulfill 审计
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-UP-QTY2',
      contactEmail: 'up2@example.test',
      productId: mainWarrantyProdId,
      productTitle: 'Wave17 质保直采商品',
      specId: 'default',
      quantity: 2,
      unitPrice: 80,
      totalAmount: 160,
      paymentMethod: 'balance',
      channel: 'web',
      status: 'fulfillment_failed',
    });

    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        'ORD-W17-UP-QTY2',
        { cards_text: 'CARD-A\nCARD-B', upstream_cost: -50 },
        'https://shop.example.test',
        actor
      )
    ).rejects.toThrow(/合法非负数值/);

    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        'ORD-W17-UP-QTY2',
        {
          cards_text: 'vip.seed@accthub.mail----Pass!999----2FA:JBSWY3DPEHPK3PXP\nREAL-CARD-2',
          upstream_cost: 40,
        },
        'https://shop.example.test',
        actor
      )
    ).rejects.toThrow(/演示样本卡密/);

    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        'ORD-W17-UP-QTY2',
        { cards_text: 'ONLY-ONE-LINE', upstream_cost: 40 },
        'https://shop.example.test',
        actor
      )
    ).rejects.toThrow(/少于订单购买件数/);

    const fulfilled = await manualFulfillLocalOrder(
      ctx.env,
      'ORD-W17-UP-QTY2',
      { cards_text: 'REAL-UP-LINE-1\nREAL-UP-LINE-2', upstream_cost: 48.5, upstream_order_no: 'SUP-99' },
      'https://shop.example.test',
      actor
    );
    expect(fulfilled.status).toBe('delivered');
    expect(fulfilled.count).toBe(2);

    const audits = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'order.upstream_manual_fulfill'));
    expect(audits).toHaveLength(1);
  });

  it('4. 多渠道通知中心：找回密码 6 位验证码日志脱敏、Mailgun 域名门禁、Telegram 超长告警截断与外部 Webhook 防重放及推广返佣联动', async () => {
    // Mailgun 未配域名时 isMailConfigAutoDeliveryReady 为 false；password_reset 邮件主题中的 6 位 OTP 写入日志须脱敏
    expect(
      isMailConfigAutoDeliveryReady({
        enabled: true,
        auto_send_order: true,
        provider: 'mailgun',
        from_email: 'bot@mg.example.test',
        api_key: 'key-12345',
        mailgun_domain: '',
        api_endpoint: '',
      })
    ).toBe(false);

    await saveSiteMailConfig(ctx.env, 0, {
      enabled: true,
      provider: 'resend',
      from_email: 'security@accthub.test',
      api_key: 're_sec_key_999',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 'resend-otp-1' }))
    );

    await sendSiteEmail(ctx.env, 0, {
      to: 'victim-admin@example.test',
      subject: '【AcctHub】密码重置验证码：839204（10分钟内有效）',
      html: '<p>您的验证码是 839204</p>',
      text: '您的验证码是 839204',
      scene: 'password_reset',
    });

    const mailPanel = await getAdminMailConfig(ctx.env);
    expect(mailPanel.logs).toHaveLength(1);
    expect(mailPanel.logs[0]?.subject).not.toContain('839204');
    expect(mailPanel.logs[0]?.subject).toContain('******');
    const [rawLog] = await ctx.db.select().from(emailDeliveryLogs);
    expect(rawLog.subject).not.toContain('839204');

    // 运营通知配置白名单过滤、URL #fragment 拦截、审计留痕与 >4096 字符 Telegram 告警安全截断投递
    await expect(
      updateAdminNotifyConfig(ctx.env, {
        webhook_url: 'https://hooks.example.test/ops#frag',
      })
    ).rejects.toThrow(/片段/);

    const actor = {
      actorUserId: 1,
      actorEmail: 'test-operator@example.test',
      actorRole: 'admin',
      ip: '203.0.113.11',
    };
    await updateAdminNotifyConfig(
      ctx.env,
      {
        tg_bot_token: '123456789:ABCDEF_valid_bot_token_1234567890',
        tg_chat_id: '-10099887766',
        events: ['upstream_alert', 'malicious_event_xyz'],
      },
      actor
    );
    const savedNotifyCfg = await getOpsNotifyConfig(ctx.env);
    expect(savedNotifyCfg.events).toEqual(['upstream_alert']);

    const notifyAudits = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'notify.config_update'));
    expect(notifyAudits).toHaveLength(1);

    let sentTgText = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body || '{}')) as { text?: string };
        sentTgText = parsed.text || '';
        return Response.json({ ok: true });
      })
    );
    const hugeDetail = 'X'.repeat(6000);
    const tgRes = await dispatchOpsNotification(ctx.env, 'upstream_alert', '超长上游堆栈异常告警', [
      `错误详情：${hugeDetail}`,
    ]);
    expect(tgRes.sentTelegram).toBe(true);
    expect(sentTgText.length).toBeGreaterThan(3000);
    expect(sentTgText.length).toBeLessThanOrEqual(3950);

    // 出站 Webhook 创建/清空密钥审计 + 外部入站履约回调防重放 + upstream_pending 异步成单自动派发 Affiliate 推广佣金
    await updateSiteAffiliateConfig(ctx.env, 0, {
      enabled: true,
      commission_rate: 0.1,
      min_order_amount: 10,
      max_reward: 50,
    });
    const [referrer] = await ctx.db
      .insert(users)
      .values({
        email: 'w17-ref@example.test',
        displayName: 'W17推广员',
        passwordHash: await hashPassword('RefPass123!'),
        role: 'user',
      })
      .returning();
    const refCode = await ensureUserReferralCode(ctx.db, referrer.id);
    expect(refCode).toMatch(/^AH/);
    const [referredBuyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w17-referred@example.test',
        displayName: 'W17受邀买家',
        passwordHash: await hashPassword('BuyerPass123!'),
        role: 'user',
        referredByUserId: referrer.id,
      })
      .returning();

    const whCreateRes = await ctx.jsonRequest<{ ok: boolean; webhook: { id: number; has_secret: boolean } }>(
      '/api/admin/webhooks',
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({
          name: '外部履约回填通道',
          url: 'https://fulfill.example.test/webhook',
          secret: 'whsec_w17_inbound_callback_secret',
          events: ['order.delivered'],
          enabled: true,
          allow_fulfill_override: true,
        }),
      }
    );
    expect(whCreateRes.status).toBe(201);
    expect(whCreateRes.data.webhook.has_secret).toBe(true);

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W17-WH-AFF',
      userId: referredBuyer.id,
      agentId: 0,
      contactEmail: referredBuyer.email,
      productId: mainWarrantyProdId,
      productTitle: 'Wave17 质保直采商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      settlementMode: 'platform_collect',
      paymentMethod: 'stripe',
      channel: 'web',
      status: 'upstream_pending',
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const sampleBody = JSON.stringify({
      order_no: 'ORD-W17-WH-AFF',
      delivered_payload: 'vip.demo@accthub.mail----Pass!123----2FA:JBSWY3DPEHPK3PXP',
    });
    const sampleSig = await computeWebhookHmacHex('whsec_w17_inbound_callback_secret', ts, sampleBody);
    const sampleCb = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sampleSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-sample-1',
      },
      body: sampleBody,
    });
    expect(sampleCb.status).toBe(400);

    const validBody = JSON.stringify({
      order_no: 'ORD-W17-WH-AFF',
      delivered_payload: 'WEBHOOK-REAL-CARD-2026----Pass#8899',
    });
    const validSig = await computeWebhookHmacHex('whsec_w17_inbound_callback_secret', ts, validBody);
    const firstCb = await ctx.jsonRequest<{ ok: boolean; status: string }>('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${validSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-real-1',
      },
      body: validBody,
    });
    expect(firstCb.status).toBe(200);
    expect(firstCb.data.status).toBe('delivered');

    // 同一签名/Delivery-Id 重放立即拦截（409）
    const replayCb = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${validSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-real-1',
      },
      body: validBody,
    });
    expect(replayCb.status).toBe(409);

    // 验证 Affiliate 推广返佣已原子立项并完成入账（100 * 10% = 10 元）
    const affRows = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, 'ORD-W17-WH-AFF'));
    expect(affRows).toHaveLength(1);
    expect(affRows[0]?.rewardAmount).toBe(10);
    expect(affRows[0]?.status).toBe('settled');

    // 验证 clear_secret 与审计记录闭环
    const whClearRes = await ctx.jsonRequest<{ webhook: { has_secret: boolean } }>(
      `/api/admin/webhooks/${whCreateRes.data.webhook.id}`,
      {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ clear_secret: true, allow_fulfill_override: false }),
      }
    );
    expect(whClearRes.status).toBe(200);
    expect(whClearRes.data.webhook.has_secret).toBe(false);

    const whCreateAudit = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'webhook.create'));
    const whUpdateAudit = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'webhook.update'));
    expect(whCreateAudit).toHaveLength(1);
    expect(whUpdateAudit).toHaveLength(1);
  });

  it('5. 前端 Wave 17 剩余管理分栏按需拆包体积预算与 WarrantyStatusBadge 零 TicketOrderCard 静态耦合守卫', () => {
    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (!fs.existsSync(assetsDir)) return;

    const files = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
    const findSize = (prefix: string): number => {
      const match = files.find((f) => f.startsWith(`${prefix}-`));
      expect(match, `missing built chunk for ${prefix}`).toBeDefined();
      return fs.statSync(path.join(assetsDir, match as string)).size;
    };

    // 目标管理面板与抽屉拆包体积上限（字节）
    expect(findSize('UpstreamSourceDrawer')).toBeLessThan(26_500);
    expect(findSize('AdminPage')).toBeLessThan(19_000);
    expect(findSize('UpstreamCatalogTab')).toBeLessThan(19_500);
    expect(findSize('AdminCategoryManager')).toBeLessThan(19_500);
    expect(findSize('TicketOrderCard')).toBeLessThan(10_500);
    expect(findSize('AdminMembersTab')).toBeLessThan(13_500);
    expect(findSize('AdminTiersCard')).toBeLessThan(15_800);
    expect(findSize('AdminMarketingPanel')).toBeLessThan(13_000);
    expect(findSize('WarrantyStatusBadge')).toBeLessThan(2_000);

    // OrdersPage 产物严禁静态引入 TicketOrderCard 子包
    const ordersChunkName = files.find((f) => f.startsWith('OrdersPage-')) as string;
    const ordersChunkCode = fs.readFileSync(path.join(assetsDir, ordersChunkName), 'utf8');
    expect(ordersChunkCode).not.toContain('TicketOrderCard-');
  });
});
