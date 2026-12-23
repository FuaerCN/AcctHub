import fs from 'node:fs';
import path from 'node:path';
import type { SupportedLocale } from '@shared/constants/enums';
import { translateApiErrorMessage } from '@shared/constants/error-codes';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '../../src/api/auth.api';
import { ApiRequestError, apiRequest } from '../../src/api/http';
import { ScrollableTabs } from '../../src/components/ScrollableTabs';
import { CardSelectionPicker } from '../../src/features/commerce/CardSelectionPicker';
import { ProductAccessGate } from '../../src/features/commerce/ProductAccessGate';
import { GroupBuySelector } from '../../src/features/commerce/ProductCommerceWidgets';
import { ProductPaymentSection } from '../../src/features/storefront/ProductPaymentSection';
import { ProductSpecSelector } from '../../src/features/storefront/ProductSpecSelector';
import { I18nProvider } from '../../src/i18n';
import { trapContainerTabFocus } from '../../src/lib/uiHelpers';
import {
  categories,
  categoryGroups,
  coupons,
  passwordResetCodes,
  products,
  users,
} from '../../worker/db/schema/index';
import { sha256Hex } from '../../worker/infra/crypto';
import { computeTotpCodeAtStep } from '../../worker/infra/totp';
import { createTestApp } from './helpers/test-app';

describe('Wave 20：5 语种按需细粒度分片、动态错误码全链路本地化防覆盖与弹窗/结账键盘无障碍对抗验证', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. 动态业务错误码 5 语种精确参数化翻译 + 前端 apiRequest 防通用错误码二次覆盖闭环', async () => {
    const dynamicSamples: Array<{ zh: string; code: string; expectedSub: Record<SupportedLocale, string> }> =
      [
        {
          zh: '两步验证连续错误已达上限，已临时锁定 300 秒',
          code: 'RATE_LIMITED',
          expectedSub: {
            'zh-CN': '300 秒',
            'zh-TW': '300 秒',
            en: '300 seconds',
            ja: '300秒',
            ko: '300초',
          },
        },
        {
          zh: '不可重放开启两步验证时使用的同一周期验证码，请等待下一个 30 秒周期后再关闭',
          code: 'UNAUTHORIZED',
          expectedSub: {
            'zh-CN': '30 秒',
            'zh-TW': '30 秒',
            en: '30-second',
            ja: '30秒',
            ko: '30초',
          },
        },
        {
          zh: '云端 2FA 密钥箱最多保存 100 条记录，请先清理无用条目',
          code: 'VALIDATION_ERROR',
          expectedSub: {
            'zh-CN': '100',
            'zh-TW': '100',
            en: '100 entries',
            ja: '100 件',
            ko: '100개',
          },
        },
        {
          zh: '需满 ¥199 才可使用该优惠券',
          code: 'VALIDATION_ERROR',
          expectedSub: {
            'zh-CN': '¥199',
            'zh-TW': '¥199',
            en: '¥199',
            ja: '¥199',
            ko: '¥199',
          },
        },
        {
          zh: '限时秒杀剩余名额仅剩 3 件，请调低购买数量',
          code: 'CONFLICT',
          expectedSub: {
            'zh-CN': '3 件',
            'zh-TW': '3 件',
            en: 'Only 3 flash-sale',
            ja: '3 点',
            ko: '3개',
          },
        },
        {
          zh: '该商品最低起购 5 件，请调高购买数量',
          code: 'VALIDATION_ERROR',
          expectedSub: {
            'zh-CN': '5 件',
            'zh-TW': '5 件',
            en: 'is 5',
            ja: '5 点',
            ko: '5개',
          },
        },
        {
          zh: '自定义卖价（¥78.00）不可低于您当前等级的拿货底价（¥85.00）',
          code: 'VALIDATION_ERROR',
          expectedSub: {
            'zh-CN': '¥78.00',
            'zh-TW': '¥85.00',
            en: '¥78.00',
            ja: '¥85.00',
            ko: '¥78.00',
          },
        },
        {
          zh: '分站自有直收订单资金未进入平台主账本，仅支持原收款渠道退款，禁止转为平台钱包余额补偿',
          code: 'VALIDATION_ERROR',
          expectedSub: {
            'zh-CN': '原收款渠道退款',
            'zh-TW': '原收款管道退款',
            en: 'original payment gateway',
            ja: '元の決済チャネル',
            ko: '원결제 수단',
          },
        },
      ];

    const locales: SupportedLocale[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'];
    for (const sample of dynamicSamples) {
      for (const loc of locales) {
        const out = translateApiErrorMessage(sample.zh, sample.code, loc, 400);
        expect(out, `${sample.zh} -> ${loc}`).toContain(sample.expectedSub[loc]);
        if (loc === 'en' || loc === 'ko') {
          expect(out, `${loc} output leaked CJK: ${out}`).not.toMatch(/[\u4e00-\u9fff]/);
        }
      }
    }

    // 真实 Worker 路由抛出动态优惠券门槛错误 + 前端 apiRequest 在 ja / ko / zh-TW / en 下保留具体译文（不被通用 VALIDATION_ERROR 覆盖）
    const ctx = createTestApp();
    try {
      const [grp] = await ctx.db
        .insert(categoryGroups)
        .values({ slug: 'w20-grp', name: 'Wave20 组', sortOrder: 1 })
        .returning();
      const [cat] = await ctx.db
        .insert(categories)
        .values({ groupId: grp.id, slug: 'w20-cat', name: 'Wave20 分类', sortOrder: 1 })
        .returning();
      const [prod] = await ctx.db
        .insert(products)
        .values({
          categoryId: cat.id,
          ownerAgentId: 0,
          slug: 'w20-i18n-prod',
          title: 'Wave20 多语种测试商品',
          basePrice: 50,
          costPrice: 20,
          stockMode: 'manual_stock',
          manualStock: 20,
          deliveryType: 'manual',
          specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 50 }]),
          isActive: 1,
        })
        .returning();

      await ctx.db.insert(coupons).values({
        ownerAgentId: 0,
        code: 'W20MIN199',
        name: '满199减20',
        discountType: 'fixed',
        discountValue: 20,
        minOrderAmount: 199,
        maxUses: 50,
        isActive: 1,
      });

      const store = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      });
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? `http://localhost${input}` : input.toString();
        return ctx.request(url, init);
      });

      for (const [loc, expectedFragment] of [
        ['ja', '¥199 以上のご注文'],
        ['ko', '최소 ¥199 이상'],
        ['zh-TW', '需滿 ¥199'],
        ['en', 'minimum order subtotal of ¥199'],
      ] as const) {
        store.set('accthub_lang', loc);
        let caught: unknown = null;
        try {
          await apiRequest('/api/storefront/coupons/validate', {
            method: 'POST',
            body: JSON.stringify({
              code: 'W20MIN199',
              subtotal: 50,
              product_id: prod.id,
              spec_id: 'default',
              quantity: 1,
            }),
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ApiRequestError);
        expect((caught as ApiRequestError).message).toContain(expectedFragment);
      }

      // 验证管理员开启 2FA 后，前端 authApi.resetPassword 识别 TOTP_REQUIRED 并携带 totp_code 完成端到端改密闭环
      store.set('accthub_lang', 'ja');
      const adminAuth = await ctx.adminHeaders();
      const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
        method: 'POST',
        headers: adminAuth,
      });
      expect(setupRes.status).toBe(200);
      const currentStep = Math.floor(Date.now() / 30_000);
      const enableCode = await computeTotpCodeAtStep(setupRes.data.secret, currentStep);
      const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ secret: setupRes.data.secret, code: enableCode }),
      });
      expect(enableRes.status).toBe(200);

      const allUsers = await ctx.db.select().from(users);
      const adminRow = allUsers.find((u) => u.role === 'admin');
      expect(adminRow).toBeDefined();
      if (!adminRow) throw new Error('admin missing');
      const emailLower = adminRow.email.toLowerCase();
      const knownOtp = '654321';
      const codeHash = await sha256Hex(`pwd-reset:0:${emailLower}:${knownOtp}`);
      const expiresAt = new Date(Date.now() + 600_000).toISOString().replace('T', ' ').slice(0, 19);
      await ctx.db.insert(passwordResetCodes).values({
        siteAgentId: 0,
        userId: adminRow.id,
        email: emailLower,
        codeHash,
        expiresAt,
      });

      let totpErr: unknown = null;
      try {
        await authApi.resetPassword(emailLower, knownOtp, 'NewAdminPass123!');
      } catch (err) {
        totpErr = err;
      }
      expect(totpErr).toBeInstanceOf(ApiRequestError);
      expect((totpErr as ApiRequestError).code).toBe('TOTP_REQUIRED');
      expect((totpErr as ApiRequestError).message).toContain('二段階認証');

      const resetTotp = await computeTotpCodeAtStep(setupRes.data.secret, currentStep + 1);
      const resetOk = await authApi.resetPassword(emailLower, knownOtp, 'NewAdminPass123!', resetTotp);
      expect(resetOk.ok).toBe(true);
    } finally {
      ctx.close();
    }
  });

  it('2. 9×4 = 36 个业务子域按需 i18n 分片拓扑校验：目录首屏瘦身、后台消除 83kB 巨石分片且单分片全部 <= 38.5kB', () => {
    const viteConfigSrc = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    for (const shardPrefix of [
      'i18n-storefront-',
      'i18n-checkout-',
      'i18n-account-',
      'i18n-agent-',
      'i18n-docs-',
      'i18n-admin-core-',
      'i18n-admin-catalog-',
      'i18n-admin-upstream-',
      'i18n-admin-ops-',
    ]) {
      expect(viteConfigSrc).toContain(shardPrefix);
    }

    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (fs.existsSync(assetsDir)) {
      const i18nFiles = fs
        .readdirSync(assetsDir)
        .filter((f) => f.startsWith('i18n-') && f.endsWith('.js'))
        .sort();
      expect(i18nFiles).toHaveLength(36);

      for (const file of i18nFiles) {
        const byteSize = fs.statSync(path.join(assetsDir, file)).size;
        expect(byteSize, `${file} exceeds 38.5kB`).toBeLessThan(38_500);
        if (file.startsWith('i18n-storefront-')) {
          expect(byteSize, `${file} storefront first-screen shard exceeds 33.5kB`).toBeLessThan(33_500);
        }
      }
    }
  });

  it('3. 全站弹窗收敛至原生 Top-Layer <dialog>、结账优惠券错误/语义组与抽屉 Tab 焦点环无障碍校验', () => {
    for (const relPath of [
      'src/features/admin/AdminCardLookupModal.tsx',
      'src/features/admin/AdminMemberModals.tsx',
      'src/features/admin/AdminOrderDetailDrawer.tsx',
    ]) {
      const code = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
      expect(code, `${relPath} should use native <dialog>`).toContain('<dialog');
      expect(code, `${relPath} should not use legacy non-dialog fixed inset-0 overlay`).not.toContain(
        'fixed inset-0'
      );
    }

    const paymentHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProductPaymentSection, {
          availablePayments: [
            { id: 'alipay_f2f', name: '支付宝当面付', description: '扫码即付', enabled: 1 },
            { id: 'stripe', name: 'Stripe', description: 'Global Card', enabled: 1, fee_rate_pct: 2.5 },
          ],
          paymentMethod: 'alipay_f2f',
          user: null,
          couponInput: 'EXPIRED99',
          appliedCoupon: null,
          couponError: '优惠券不存在、已过期或已领完',
          validatingCoupon: false,
          retailUnitPrice: 88,
          quantity: 1,
          totalSaved: 0,
          totalAmount: 88,
          balanceInsufficient: false,
          submitError: '',
          activeSpecStock: 10,
          restockEmail: '',
          restockDoneMsg: '',
          restockLoading: false,
          submitting: false,
          onSelectPayment: () => undefined,
          onOpenAuth: () => undefined,
          onCouponInputChange: () => undefined,
          onApplyCoupon: () => undefined,
          onRestockEmailChange: () => undefined,
          onRestockSubscribe: () => undefined,
        })
      )
    );
    expect(paymentHtml).toContain('id="order-coupon-err"');
    expect(paymentHtml).toContain('role="alert"');
    expect(paymentHtml).toContain('aria-invalid="true"');
    expect(paymentHtml).toContain('aria-describedby="order-coupon-err"');
    expect(paymentHtml).toContain('<fieldset');

    const specHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProductSpecSelector, {
          specs: [
            { id: 'monthly', name: '月度独享', price: 35 },
            { id: 'quarterly', name: '季度独享', price: 98 },
          ],
          stockMode: 'cards',
          deliveryType: 'auto_card',
          specStock: { monthly: 5, quarterly: 0 },
          activeSpecId: 'monthly',
          onSelectSpec: () => undefined,
        })
      )
    );
    expect(specHtml).toContain('<fieldset');
    expect(specHtml).toContain('aria-pressed="true"');
    expect(specHtml).toContain('aria-pressed="false"');

    const accessGateHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProductAccessGate, {
          productTitle: 'VIP 内测专享',
          hasAttemptedWrong: true,
          onUnlock: () => undefined,
        })
      )
    );
    expect(accessGateHtml).toContain('id="product-access-gate-err"');
    expect(accessGateHtml).toContain('role="alert"');
    expect(accessGateHtml).toContain('aria-invalid="true"');

    const groupBuyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(GroupBuySelector, {
          config: { enabled: true, size: 3, price: 19.9, hours: 24 },
          openSessions: [
            {
              id: 1,
              code: 'GB888',
              product_id: 1,
              spec_id: 'default',
              leader_name: 'Alice',
              group_price: 19.9,
              current_size: 2,
              required_size: 3,
              remaining_slots: 1,
              status: 'open',
              expires_at: '2026-12-31T00:00:00Z',
              created_at: '2026-12-12T00:00:00Z',
            },
          ],
          mode: 'join',
          selectedCode: 'GB888',
          isSignedIn: true,
          onSelectMode: () => undefined,
        })
      )
    );
    expect(groupBuyHtml).toContain('<fieldset');
    expect(groupBuyHtml).toContain('aria-pressed="true"');
    expect(groupBuyHtml).toContain('aria-pressed="false"');
    expect(groupBuyHtml).toContain('aria-label=');

    const tabsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ScrollableTabs, {
          tabs: [
            { id: 'overview', label: '概览' },
            { id: 'orders', label: '订单' },
            { id: 'security', label: '安全' },
          ],
          activeId: 'orders',
          onChange: () => undefined,
        })
      )
    );
    expect(tabsHtml).toContain('role="tablist"');
    expect(tabsHtml).toContain('tabindex="0"');
    expect(tabsHtml).toContain('tabindex="-1"');
    expect(CardSelectionPicker).toBeTypeOf('function');

    let focusedId = 'btn-last';
    const firstBtn = {
      id: 'btn-first',
      hasAttribute: () => false,
      getAttribute: () => null,
      focus: () => {
        focusedId = 'btn-first';
      },
    } as unknown as HTMLElement;
    const lastBtn = {
      id: 'btn-last',
      hasAttribute: () => false,
      getAttribute: () => null,
      focus: () => {
        focusedId = 'btn-last';
      },
    } as unknown as HTMLElement;

    const fakeContainer = {
      querySelectorAll: () => [firstBtn, lastBtn],
      contains: (el: unknown) => el === firstBtn || el === lastBtn,
    } as unknown as HTMLElement;

    vi.stubGlobal('document', {
      get activeElement() {
        return focusedId === 'btn-first' ? firstBtn : lastBtn;
      },
    });

    let forwardPrevented = false;
    trapContainerTabFocus(fakeContainer, {
      key: 'Tab',
      shiftKey: false,
      preventDefault: () => {
        forwardPrevented = true;
      },
    } as unknown as KeyboardEvent);
    expect(forwardPrevented).toBe(true);
    expect(focusedId).toBe('btn-first');

    let backwardPrevented = false;
    trapContainerTabFocus(fakeContainer, {
      key: 'Tab',
      shiftKey: true,
      preventDefault: () => {
        backwardPrevented = true;
      },
    } as unknown as KeyboardEvent);
    expect(backwardPrevented).toBe(true);
    expect(focusedId).toBe('btn-last');
  });
});
