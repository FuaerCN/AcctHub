import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { eq } from 'drizzle-orm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../src/i18n';
import { CATALOG_RENDER_BATCH, CatalogPage } from '../../src/pages/CatalogPage';
import { queryKeys } from '../../src/queries/query-keys';
import type { Product } from '../../src/types';
import {
  categories,
  categoryGroups,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  users,
} from '../../worker/db/schema/index';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { signAlipayRsa2 } from '../../worker/domains/payment/payment.alipay';
import { signEpayParams, verifyStripeWebhookSignature } from '../../worker/domains/payment/payment.gateway';
import { parsePaymentMinorUnits } from '../../worker/domains/payment/payment.receipt';
import { createPaymentIntent } from '../../worker/domains/payment/payment.service';
import { runScheduledPaymentMaintenance } from '../../worker/domains/payment/payment.status.service';
import {
  allocateUniqueUsdtAmount,
  fetchRecentUsdtChainTransfers,
} from '../../worker/domains/payment/payment.usdt';
import { hmacSha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

function arrayBufferToPem(buf: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join('\n') || b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

describe('Wave 12：四大异步支付网关验签/精度/并发重复通知对抗与首屏大目录渐进渲染验证', () => {
  let ctx: TestAppContext;
  let productId: number;
  let buyerToken: string;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-w12', name: 'AI Wave12', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'claude-w12', name: 'Claude Wave12', sortOrder: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'claude-max-w12',
        title: 'Claude Max 独享席位',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'month', name: '月付', price: 100 }]),
        isActive: 1,
      })
      .returning();
    productId = prod.id;

    await ctx.db.insert(productCards).values([
      { productId: prod.id, specId: 'month', cardContent: 'W12-CARD-001', status: 'available' },
      { productId: prod.id, specId: 'month', cardContent: 'W12-CARD-002', status: 'available' },
      { productId: prod.id, specId: 'month', cardContent: 'W12-CARD-003', status: 'available' },
    ]);

    const reg = await ctx.jsonRequest<{ token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-w12@example.test', password: 'Password123!' }),
    });
    buyerToken = reg.data.token;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. 金额最小单位解析边界：兼容网关 DECIMAL 末尾多余零（19.9000），严格拒绝亚分非零小数、科学计数法与溢出', () => {
    expect(parsePaymentMinorUnits('19.90', 2)).toBe(1990);
    expect(parsePaymentMinorUnits('19.9000', 2)).toBe(1990);
    expect(parsePaymentMinorUnits(' 88.500 ', 2)).toBe(8850);
    expect(parsePaymentMinorUnits('13.790100', 4)).toBe(137901);

    expect(parsePaymentMinorUnits('19.901', 2)).toBeNull();
    expect(parsePaymentMinorUnits('13.79015', 4)).toBeNull();
    expect(parsePaymentMinorUnits('0', 2)).toBeNull();
    expect(parsePaymentMinorUnits('-19.90', 2)).toBeNull();
    expect(parsePaymentMinorUnits('1e2', 2)).toBeNull();
    expect(parsePaymentMinorUnits(Number.NaN, 2)).toBeNull();
    expect(parsePaymentMinorUnits(Number.POSITIVE_INFINITY, 2)).toBeNull();
    expect(parsePaymentMinorUnits('99999999999999999.99', 2)).toBeNull();
  });

  it('2. 易支付回调：拦截 >64KB 请求体、HPP 重复键、算法降级、URL 查询串污染与非原始 JSON 字段，8 路并发重复通知仅履约记账一次', async () => {
    const epayCfg = JSON.stringify({
      api_url: 'https://pay.epay-w12.example',
      pid: '10086',
      key: 'epay_secret_w12_key_0123456789ab',
      pay_type: 'alipay',
    });
    await ctx.db
      .insert(paymentPlugins)
      .values({ id: 'epay', name: '易支付', description: 'Wave12', enabled: 1, configJson: epayCfg })
      .onConflictDoUpdate({ target: paymentPlugins.id, set: { enabled: 1, configJson: epayCfg } });

    const checkoutRes = await ctx.request('/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerToken}`,
      },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'month',
        quantity: 1,
        payment_method: 'epay',
        contact_email: 'epay-w12@example.test',
      }),
    });
    expect(checkoutRes.status).toBe(200);
    const checkoutJson = (await checkoutRes.json()) as {
      requires_payment: boolean;
      payment_intent: { intent_no: string };
      order: { order_no: string };
    };
    const intentNo = checkoutJson.payment_intent.intent_no;

    // (a) >64KB 超大请求体直接 413 熔断
    const hugeRes = await ctx.request('/api/payments/webhook/epay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `out_trade_no=${intentNo}&pad=${'A'.repeat(66_000)}`,
    });
    expect(hugeRes.status).toBe(413);

    // (b) HTTP 参数污染（重复 money 参数）直接 400 拒绝
    const hppRes = await ctx.request(
      `/api/payments/webhook/epay?pid=10086&out_trade_no=${intentNo}&money=100.00&money=0.01&sign=0123456789abcdef0123456789abcdef`
    );
    expect(hppRes.status).toBe(400);
    expect(await hppRes.text()).toContain('duplicate parameter money');

    // (c) sign_type 伪造降级为 RSA 直接拒绝
    const baseValidParams: Record<string, string> = {
      pid: '10086',
      trade_no: 'EPAY20261212000888',
      out_trade_no: intentNo,
      type: 'alipay',
      name: 'Claude Max',
      money: '100.0000', // 验证 MySQL DECIMAL(10,4) 末尾零兼容
      trade_status: 'TRADE_SUCCESS',
    };
    const validSign = signEpayParams(baseValidParams, 'epay_secret_w12_key_0123456789ab');

    const badAlgoRes = await ctx.request('/api/payments/webhook/epay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...baseValidParams, sign_type: 'RSA', sign: validSign }).toString(),
    });
    expect(badAlgoRes.status).toBe(400);

    // (d) JSON 回调中携带对象/数组类型参数拒绝隐式 [object Object] 转换
    const badJsonRes = await ctx.request('/api/payments/webhook/epay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...baseValidParams, extra: { nested: 1 }, sign: validSign }),
    });
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.text()).toContain('non-primitive parameter');

    // (e) POST 表单存在时隔离 URL 查询串污染，且 8 路并发重复回调仅核销发卡 1 次
    const formBody = new URLSearchParams({
      ...baseValidParams,
      sign_type: 'MD5',
      sign: validSign,
    }).toString();

    const concurrentResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        ctx.request('/api/payments/webhook/epay?money=0.01&injected=evil', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: formBody,
        })
      )
    );
    for (const res of concurrentResponses) {
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('success');
    }

    const soldCards = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(soldCards.filter((c) => c.status === 'sold')).toHaveLength(1);

    const recon = await getFinanceReconciliation(ctx.env);
    expect(recon.integrity_checks).toHaveLength(7);
    expect(recon.integrity_checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('3. Stripe 与支付宝当面付回调：拦截重复时间戳 t=、跨单 client_reference_id 投毒、RSA1 降级及商家出资券少付（receipt_amount < total_amount）', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawStripeBody = JSON.stringify({ id: 'evt_test_1' });
    const stripeSecret = 'whsec_w12_test_secret';
    const sigHex = await hmacSha256Hex(stripeSecret, `${nowSec}.${rawStripeBody}`);

    // Stripe 重复 t= 时间戳头直接拒绝
    const dupTsCheck = await verifyStripeWebhookSignature(
      rawStripeBody,
      `t=${nowSec},t=${nowSec - 5},v1=${sigHex}`,
      stripeSecret
    );
    expect(dupTsCheck.valid).toBe(false);
    expect(dupTsCheck.reason).toContain('重复的 t');

    // Stripe 非整数时间戳直接拒绝
    const floatTsCheck = await verifyStripeWebhookSignature(
      rawStripeBody,
      `t=${nowSec}.5,v1=${sigHex}`,
      stripeSecret
    );
    expect(floatTsCheck.valid).toBe(false);

    // Stripe client_reference_id 与 metadata.intent_no 冲突在密钥路由前即 401 阻断
    const mismatchRes = await ctx.request('/api/payments/webhook/stripe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': `t=${nowSec},v1=${sigHex}`,
      },
      body: JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_live_w12_conflict',
            client_reference_id: 'PAY_TENANT_A',
            metadata: { intent_no: 'PAY_PLATFORM_B' },
          },
        },
      }),
    });
    expect(mismatchRes.status).toBe(401);

    // 支付宝当面付真实 RSA2 密钥对签名对抗
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    const privatePem = arrayBufferToPem(
      await crypto.subtle.exportKey('pkcs8', keyPair.privateKey),
      'PRIVATE KEY'
    );
    const publicPem = arrayBufferToPem(
      await crypto.subtle.exportKey('spki', keyPair.publicKey),
      'PUBLIC KEY'
    );

    const alipayCfg = JSON.stringify({
      app_id: '2026000199998888',
      seller_id: '2088102146225135',
      private_key: privatePem,
      alipay_public_key: publicPem,
    });
    await ctx.db
      .insert(paymentPlugins)
      .values({
        id: 'alipay_f2f',
        name: '支付宝当面付',
        description: 'Wave12',
        enabled: 1,
        configJson: alipayCfg,
      })
      .onConflictDoUpdate({ target: paymentPlugins.id, set: { enabled: 1, configJson: alipayCfg } });

    vi.stubGlobal('fetch', async () =>
      Response.json({
        alipay_trade_precreate_response: {
          code: '10000',
          msg: 'Success',
          qr_code: 'https://qr.alipay.com/bax09999w12',
          out_trade_no: 'IGNORED',
        },
      })
    );

    const checkoutRes = await ctx.request('/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerToken}`,
      },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'month',
        quantity: 1,
        payment_method: 'alipay_f2f',
        contact_email: 'alipay-w12@example.test',
      }),
    });
    expect(checkoutRes.status).toBe(200);
    const { payment_intent: intent } = (await checkoutRes.json()) as {
      payment_intent: { intent_no: string };
    };

    // (a) 攻击者使用商家出资立减券：total_amount=100.00，但商家实收 receipt_amount=85.00 -> 严词拒绝核销
    const underpayParams: Record<string, string> = {
      app_id: '2026000199998888',
      seller_id: '2088102146225135',
      out_trade_no: intent.intent_no,
      trade_no: '20261212220014999901',
      trade_status: 'TRADE_SUCCESS',
      total_amount: '100.00',
      receipt_amount: '85.00',
    };
    const underpaySign = await signAlipayRsa2(underpayParams, privatePem);
    const underpayRes = await ctx.request('/api/payments/webhook/alipay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...underpayParams, sign_type: 'RSA2', sign: underpaySign }).toString(),
    });
    expect(underpayRes.status).toBe(400);

    // (b) seller_id 不匹配 -> 严词拒绝核销
    const wrongSellerParams: Record<string, string> = {
      ...underpayParams,
      seller_id: '2088000000009999',
      receipt_amount: '100.00',
    };
    const wrongSellerSign = await signAlipayRsa2(wrongSellerParams, privatePem);
    const wrongSellerRes = await ctx.request('/api/payments/webhook/alipay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...wrongSellerParams,
        sign_type: 'RSA2',
        sign: wrongSellerSign,
      }).toString(),
    });
    expect(wrongSellerRes.status).toBe(400);

    // (c) sign_type=RSA 降级 -> 严词拒绝核销
    const fullPayParams: Record<string, string> = {
      ...underpayParams,
      receipt_amount: '100.00',
    };
    const fullPaySign = await signAlipayRsa2(fullPayParams, privatePem);
    const downgradeRes = await ctx.request('/api/payments/webhook/alipay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fullPayParams, sign_type: 'RSA', sign: fullPaySign }).toString(),
    });
    expect(downgradeRes.status).toBe(400);

    // (d) 合法 RSA2 + receipt_amount === total_amount 正常核销发卡
    const okRes = await ctx.request('/api/payments/webhook/alipay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fullPayParams, sign_type: 'RSA2', sign: fullPaySign }).toString(),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('success');

    const [paidIntent] = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intent.intent_no));
    expect(paidIntent?.status).toBe('paid');
    expect(paidIntent?.fulfillStatus).toBe('done');
  });

  it('4. USDT 链上收款：修复 rate_markup=0 被误加价 2%，15 路同金额并发下单零撞单，且宽限期末尾整秒内 +850ms 区块交易精准核销', async () => {
    const wallet = 'TWave12UsdtRecipientAddress1234567';
    const usdtCfgObj = {
      wallet_address: wallet,
      usdt_cny_rate: 10,
      rate_markup: 0,
      auto_fx: false,
    };
    await ctx.db
      .insert(paymentPlugins)
      .values({
        id: 'usdt_trc20',
        name: 'USDT-TRC20',
        description: 'Wave12 USDT',
        enabled: 1,
        configJson: JSON.stringify(usdtCfgObj),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: { enabled: 1, configJson: JSON.stringify(usdtCfgObj) },
      });

    // (a) rate_markup: 0 严格使用零加价汇率 10（100 CNY -> 10.0001 USDT，不会误回退 0.02 变成 10.2001）
    const zeroMarkupAlloc = await allocateUniqueUsdtAmount(ctx.env, 100, usdtCfgObj, 'usdt_trc20');
    expect(zeroMarkupAlloc.rateUsed).toBe(10);
    expect(zeroMarkupAlloc.payAmount).toBe(10.0001);

    // (b) 15 路同金额并发创建 USDT 支付单：全部成功且分配 15 个互不冲突的 4 位小数金额
    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'usdt-w12@example.test', displayName: 'USDT Buyer', passwordHash: 'x' })
      .returning();

    const concurrentIntents = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        createPaymentIntent(ctx.env, {
          bizType: 'wallet_recharge',
          bizRef: `RCH-W12-${idx}`,
          userId: buyer.id,
          siteAgentId: 0,
          provider: 'usdt_trc20',
          amountCny: 100,
          subject: 'Wave12 并发充值',
          originUrl: 'http://localhost',
          returnUrl: 'http://localhost/account',
        })
      )
    );
    const allocatedSet = new Set(concurrentIntents.map((i) => i.pay_amount.toFixed(4)));
    expect(allocatedSet.size).toBe(15);

    // (c) EVM 链非法浮点/超长 timeStamp 过滤验证
    const evmWallet = '0x1111111111111111111111111111111111112222';
    vi.stubGlobal('fetch', async () =>
      Response.json({
        status: '1',
        message: 'OK',
        result: [
          {
            hash: '0xbadfloat',
            to: evmWallet,
            value: '10000100',
            timeStamp: '1760000000.5',
            tokenDecimal: '6',
            contractAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
            confirmations: '12',
          },
        ],
      })
    );
    const evmFiltered = await fetchRecentUsdtChainTransfers('usdt_erc20', { wallet_address: evmWallet }, 0);
    expect(evmFiltered).toHaveLength(0);

    // (d) 宽限期末尾整秒内（expires_at + 2h + 850ms）的 TRC20 区块交易精准匹配不漏单
    const targetIntent = concurrentIntents[0];
    const fixedCreated = '2026-12-12 00:00:00';
    const fixedExpires = '2026-12-12 00:20:00';
    await ctx.db
      .update(paymentIntents)
      .set({ createdAt: fixedCreated, expiresAt: fixedExpires })
      .where(eq(paymentIntents.intentNo, targetIntent.intent_no));

    const boundaryMs = Date.parse('2026-12-12T02:20:00Z') + 850;
    const atomicStr = String(Math.round(targetIntent.pay_amount * 1_000_000));
    vi.stubGlobal('fetch', async () =>
      Response.json({
        success: true,
        data: [
          {
            transaction_id: 'tx_w12_boundary_850ms',
            value: atomicStr,
            block_timestamp: boundaryMs,
            to: wallet,
            type: 'Transfer',
            token_info: { decimals: 6, address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
          },
        ],
      })
    );

    const maint = await runScheduledPaymentMaintenance(ctx.env, 'http://localhost');
    expect(maint.matchedUsdt).toBe(1);

    const [rechargedUser] = await ctx.db.select().from(users).where(eq(users.id, buyer.id));
    expect(rechargedUser?.balance).toBe(100);
  });

  it('5. 商城首屏大目录渐进窗口渲染：130 件商品首帧严格裁剪挂载 48 张卡片并提供剩余数量渐进加载入口', async () => {
    const listRes = await ctx.jsonRequest<{ items: Product[] }>('/api/storefront/products?category=all');
    expect(listRes.status).toBe(200);
    const baseProduct = listRes.data.items[0];
    expect(baseProduct).toBeDefined();

    const mockProducts: Product[] = Array.from({ length: 130 }, (_, idx) => ({
      ...baseProduct,
      id: idx + 1,
      slug: `prod-w12-${idx + 1}`,
      title: `Wave 12 高并发席位 #${idx + 1}`,
      title_en: `Wave 12 Seat #${idx + 1}`,
    }));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    qc.setQueryData(queryKeys.products({ category: 'featured', q: undefined, tag: undefined }), {
      items: mockProducts,
    });

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          null,
          createElement(
            MemoryRouter,
            { initialEntries: ['/'] },
            createElement(CatalogPage, {
              bootstrap: null,
              user: null,
              onOpenSearch: () => undefined,
              onOpenAnnouncements: () => undefined,
              onSelectAnnouncement: () => undefined,
              onOpenWelcomePopup: () => undefined,
            })
          )
        )
      )
    );

    const mountedRows = html.match(/acct-catalog-row/g) ?? [];
    expect(mountedRows).toHaveLength(CATALOG_RENDER_BATCH);
    expect(html).toContain('Wave 12 高并发席位 #1');
    expect(html).toContain(`Wave 12 高并发席位 #${CATALOG_RENDER_BATCH}`);
    expect(html).not.toContain(`Wave 12 高并发席位 #${CATALOG_RENDER_BATCH + 1}`);
    expect(html).toContain(String(130 - CATALOG_RENDER_BATCH));
  });
});
