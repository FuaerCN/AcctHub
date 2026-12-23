import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';
import { ERROR_MESSAGE_PATTERN } from '../../src/i18n/toast-keywords';
import {
  attachDialogLightDismissFallback,
  closeDialogSmoothly,
  handleRovingTabKeyDown,
  rememberDialogTrigger,
} from '../../src/lib/uiHelpers';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  products,
  siteSettings,
  tenantDomains,
  users,
} from '../../worker/db/schema/index';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsx(full));
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

describe('Wave 35：5 语种动态文案覆盖、治理错误码对齐与无障碍键盘/焦点/ARIA 深度对抗测试', () => {
  let ctx: TestAppContext | null = null;

  beforeEach(() => {
    resetRateLimitBucketsForTest();
  });

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('1. 全部 22 个分片命名空间 5 语种键对称、非空且 en/ko 零汉字残留', async () => {
    const nsRoot = join(process.cwd(), 'src/i18n/namespaces');
    const nsDirs = readdirSync(nsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(nsDirs.length).toBeGreaterThanOrEqual(22);

    const discountFoldKeys = new Set(['affDescPart1', 'affDescPart2']);
    const extractVars = (s: string) =>
      [
        ...new Set(
          [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) =>
            /^(zhFold|safeFold|fold|offPct|ratePct|safePct|pct)$/.test(m[1]) ? 'DISCOUNT_VAR' : m[1]
          )
        ),
      ]
        .sort()
        .join(',');

    for (const ns of nsDirs) {
      const [modZhCN, modZhTW, modEn, modJa, modKo] = await Promise.all([
        import(`../../src/i18n/namespaces/${ns}/zh-CN.ts`),
        import(`../../src/i18n/namespaces/${ns}/zh-TW.ts`),
        import(`../../src/i18n/namespaces/${ns}/en.ts`),
        import(`../../src/i18n/namespaces/${ns}/ja.ts`),
        import(`../../src/i18n/namespaces/${ns}/ko.ts`),
      ]);

      const base = Object.values(modZhCN)[0] as Record<string, string>;
      const dicts = {
        'zh-TW': Object.values(modZhTW)[0] as Record<string, string>,
        en: Object.values(modEn)[0] as Record<string, string>,
        ja: Object.values(modJa)[0] as Record<string, string>,
        ko: Object.values(modKo)[0] as Record<string, string>,
      };

      const baseKeys = Object.keys(base).sort();
      for (const [loc, dict] of Object.entries(dicts)) {
        expect(Object.keys(dict).sort(), `命名空间键不对称: ${ns}/${loc}`).toEqual(baseKeys);
        for (const k of baseKeys) {
          if (base[k].trim().length > 0 && !/(Prefix|Suffix|Unit)$/.test(k)) {
            expect(dict[k].trim().length, `空翻译串: ${ns}/${loc}.${k}`).toBeGreaterThan(0);
          }
          if (!discountFoldKeys.has(k)) {
            expect(extractVars(dict[k]), `占位符不一致: ${ns}/${loc}.${k}`).toBe(extractVars(base[k]));
          }
        }
      }
      for (const k of baseKeys) {
        expect(dicts.en[k], `英文分片残留汉字: ${ns}/en.${k}`).not.toMatch(/[\u4e00-\u9fff]/);
        expect(dicts.ko[k], `韩文分片残留汉字: ${ns}/ko.${k}`).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });

  it('2. 工单锁/OAuth 回调守卫/RBAC 守恒/SaaS 域名配额/B2B 白名单/Zod 校验 5 语种精准对齐与 Toast 错误识别', () => {
    const cases: Array<[string, string, number, string, string[]?]> = [
      ['关联订单已进入退款流程，售后工单已锁定，无法继续追加回复', 'CONFLICT', 409, 'refund process'],
      [
        '关联订单已有另一张处理中的售后工单（TK-W35-09），请在该工单中继续跟进',
        'CONFLICT',
        409,
        'Another active support ticket (TK-W35-09)',
        ['TK-W35-09'],
      ],
      [
        '该工单存在待确认的售后换新采购，请等待换新结果落定后再关闭工单',
        'CONFLICT',
        409,
        'replacement procurement is still pending',
      ],
      [
        '该订单累计换新数量已达上限（最多 3 件，已受理 3 件）',
        'CONFLICT',
        409,
        'Replacement limit reached',
        ['3'],
      ],
      [
        'OAuth 回调域名与发起授权的站点域名不一致，已安全拦截',
        'FORBIDDEN',
        403,
        'OAuth callback domain mismatch',
      ],
      [
        '管理员账号仅支持密码与两步验证登录，不支持绑定第三方快捷登录',
        'FORBIDDEN',
        403,
        'third-party social login is disabled',
      ],
      ['微信授权令牌交换失败', 'BAD_GATEWAY', 502, 'WeChat'],
      [
        '不可通过会员调账接口修改管理员账号余额',
        'FORBIDDEN',
        403,
        'Administrator account balances cannot be modified',
      ],
      [
        '该会员账户仍有未结余额或推广消费金，为保障资金守恒不可物理删除，请改用「拉黑」',
        'CONFLICT',
        409,
        'Cannot permanently delete a member',
      ],
      [
        '您当前等级最多可绑定 5 个独立域名，请先解绑旧域名或升级等级',
        'FORBIDDEN',
        403,
        'allows up to 5 custom domain(s)',
        ['5'],
      ],
      [
        '站内钱包充值与代理升级属于全站主账本负债，禁止路由至分站私有直收通道',
        'FORBIDDEN',
        403,
        'main platform ledger',
      ],
      [
        'USDT_TRC20 链上支付尚未启用，请切换其他支付方式',
        'BAD_REQUEST',
        400,
        'USDT_TRC20 on-chain payment is not enabled',
        ['USDT_TRC20'],
      ],
      [
        'IP_NOT_IN_WHITELIST: 请求 IP (203.0.113.42) 不在对接白名单中',
        'FORBIDDEN',
        403,
        'not in the reseller IP allowlist',
        ['IP_NOT_IN_WHITELIST:', '203.0.113.42'],
      ],
      ['管理员密码至少需要 8 位字符', 'VALIDATION_ERROR', 400, 'at least 8 characters', ['8']],
    ];

    for (const [raw, code, status, enSnippet, mustKeep] of cases) {
      const enText = translateApiErrorMessage(raw, code, 'en', status);
      expect(enText).toContain(enSnippet);
      expect(enText).not.toMatch(/[\u4e00-\u9fff]/);
      expect(translateApiErrorMessage(raw, code, 'ko', status)).not.toMatch(/[\u4e00-\u9fff]/);

      for (const loc of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const) {
        const localized = translateApiErrorMessage(raw, code, loc, status);
        if (loc !== 'zh-CN') expect(localized, `未翻译: ${loc} -> ${raw}`).not.toBe(raw);
        for (const token of mustKeep ?? []) expect(localized).toContain(token);
        expect(ERROR_MESSAGE_PATTERN.test(localized), `Toast 错误词表未命中 (${loc}): ${localized}`).toBe(
          true
        );
      }
    }
  });

  it('3. 真实 D1 + Hono 端到端：导购推荐、到货提醒多语种商品标题及停业/管理门禁/B2B 白名单 5 语种响应', async () => {
    ctx = createTestApp();
    await ctx.db.insert(siteSettings).values([
      { key: 'brand_name', value: 'AcctHub Test' },
      { key: 'main_hostnames', value: 'localhost' },
    ]);

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-suite', name: 'AI 生产力', nameEn: 'AI Suite', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({
        groupId: grp.id,
        slug: 'claude-code',
        name: 'Claude 编程',
        nameEn: 'Claude Code',
        sortOrder: 1,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'claude-max-seat',
        title: 'Claude Max 独享编程席位',
        titleEn: 'Claude Max Dedicated Coding Seat',
        subtitle: '原生 IDE 高速接入',
        translationsJson: JSON.stringify({
          'zh-TW': { title: 'Claude Max 獨享編程席位' },
          en: { title: 'Claude Max Dedicated Coding Seat' },
          ja: { title: 'Claude Max 専用コーディング席' },
          ko: { title: 'Claude Max 전용 코딩 좌석' },
        }),
        basePrice: 88,
        costPrice: 50,
        stockMode: 'manual',
        manualStock: 5,
        isFeatured: 1,
        isActive: 1,
        tagsJson: JSON.stringify(['claude', 'cursor', 'ide']),
      })
      .returning();

    const conciergeEn = await ctx.jsonRequest<{ reasoning: string }>('/api/storefront/concierge/match', {
      method: 'POST',
      headers: { 'X-Lang': 'en' },
      body: JSON.stringify({ prompt: 'cursor ide' }),
    });
    expect(conciergeEn.status).toBe(200);
    expect(conciergeEn.data.reasoning).toContain('Selected 1 high-match offerings');
    expect(conciergeEn.data.reasoning).not.toMatch(/[\u4e00-\u9fff]/);

    const conciergeJa = await ctx.jsonRequest<{ reasoning: string }>('/api/storefront/concierge/match', {
      method: 'POST',
      headers: { 'Accept-Language': 'ja-JP,ja;q=0.9' },
      body: JSON.stringify({ prompt: 'cursor' }),
    });
    expect(conciergeJa.status).toBe(200);
    expect(conciergeJa.data.reasoning).toContain('リアルタイム在庫から');

    const restockKo = await ctx.jsonRequest<{ ok: boolean; message: string }>(
      '/api/storefront/restock-subscribe',
      {
        method: 'POST',
        headers: { 'X-Lang': 'ko' },
        body: JSON.stringify({ product_id: prod.id, email: 'buyer-ko@example.test' }),
      }
    );
    expect(restockKo.status).toBe(200);
    expect(restockKo.data.message).toContain('Claude Max 전용 코딩 좌석');
    expect(restockKo.data.message).toContain('재입고 알림이 등록되었습니다');
    expect(restockKo.data.message).not.toMatch(/[\u4e00-\u9fff]/);

    const restockJa = await ctx.jsonRequest<{ ok: boolean; message: string }>(
      '/api/storefront/restock-subscribe',
      {
        method: 'POST',
        headers: { 'X-Lang': 'ja' },
        body: JSON.stringify({ product_id: prod.id, email: 'buyer-ja@example.test' }),
      }
    );
    expect(restockJa.status).toBe(200);
    expect(restockJa.data.message).toContain('Claude Max 専用コーディング席');
    expect(restockJa.data.message).toContain('入荷通知を登録しました');

    const pwdHash = await hashPassword('ResellerPass123!');
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'pro',
        name: '旗舰版',
        minRecharge: 0,
        discountRate: 0.8,
        allowCustomDomain: 1,
        maxCustomDomains: 3,
      })
      .returning();
    const [agentOwner] = await ctx.db
      .insert(users)
      .values({
        email: 'suspended-owner@example.test',
        displayName: 'Suspended Owner',
        passwordHash: pwdHash,
        role: 'agent',
      })
      .returning();
    const [suspendedAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentOwner.id,
        tierId: tier.id,
        slug: 'suspended-shop',
        brandName: 'Suspended Partner',
        apiKey: 'rk_suspended_masked',
        status: 'suspended',
      })
      .returning();
    await ctx.db.insert(tenantDomains).values({
      agentId: suspendedAgent.id,
      hostname: 'suspended.partner.test',
      domainType: 'custom',
      isPrimary: 1,
      status: 'active',
    });

    const rawApiKey = 'rk_live_wave35_reseller_secret_key_123456';
    const [activeOwner] = await ctx.db
      .insert(users)
      .values({
        email: 'active-reseller@example.test',
        displayName: 'Active Reseller',
        passwordHash: pwdHash,
        role: 'agent',
      })
      .returning();
    await ctx.db.insert(agents).values({
      userId: activeOwner.id,
      tierId: tier.id,
      slug: 'active-reseller',
      brandName: 'Active Reseller',
      status: 'active',
      apiKey: 'rk_live_wave_masked',
      apiKeyHash: await sha256Hex(rawApiKey),
      apiIpWhitelist: '198.51.100.10',
    });

    const suspendedBoot = await ctx.jsonRequest<{ error: string }>(
      'http://suspended.partner.test/api/storefront/bootstrap',
      { headers: { 'X-Lang': 'en' } }
    );
    expect(suspendedBoot.status).toBe(403);
    expect(suspendedBoot.data.error).toBe('This partner storefront is currently suspended.');

    const adminUnauth = await ctx.jsonRequest<{ error: string }>('/api/admin/overview', {
      headers: { 'X-Lang': 'ja' },
    });
    expect(adminUnauth.status).toBe(403);
    expect(adminUnauth.data.error).toBe('管理者権限が必要です。');

    const resellerIpDenied = await ctx.jsonRequest<{ error: string }>('/api/v1/reseller/balance', {
      headers: {
        Authorization: `Bearer ${rawApiKey}`,
        'CF-Connecting-IP': '203.0.113.77',
        'X-Lang': 'en',
      },
    });
    expect(resellerIpDenied.status).toBe(403);
    expect(resellerIpDenied.data.error).toContain('IP_NOT_IN_WHITELIST:');
    expect(resellerIpDenied.data.error).toContain('203.0.113.77');
    expect(resellerIpDenied.data.error).toContain('reseller IP allowlist');
  });

  it('4. WAI-ARIA 键盘方向键循环焦点、原生 <dialog> 触发焦点还原与全仓纯图标按钮/Tablist 零违规守卫', async () => {
    let activeEl: unknown = null;
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevDialogCtor = globalThis.HTMLDialogElement;
    try {
      const bodyObj = { tagName: 'BODY' };
      const docStub = Object.assign(new EventTarget(), {
        body: bodyObj,
        documentElement: { tagName: 'HTML' },
        get activeElement() {
          return activeEl;
        },
      });
      globalThis.document = docStub as unknown as Document;
      globalThis.window = { CSS: { supports: () => false } } as unknown as Window & typeof globalThis;
      globalThis.HTMLDialogElement = class {
        closedBy = 'any';
      } as unknown as typeof HTMLDialogElement;

      const ids = ['tab-a', 'tab-b', 'tab-c'] as const;
      const buttons: HTMLElement[] = [];
      const tablist = {
        querySelectorAll: () => buttons,
      } as unknown as HTMLElement;
      for (const id of ids) {
        const btn = {
          id,
          parentElement: tablist,
          closest: (sel: string) => (sel === '[role="tablist"]' ? tablist : null),
          focus() {
            activeEl = btn;
          },
          scrollIntoView: vi.fn(),
        } as unknown as HTMLElement;
        buttons.push(btn);
      }

      let selected: (typeof ids)[number] = 'tab-a';
      const preventDefault = vi.fn();
      buttons[0].focus();

      handleRovingTabKeyDown(
        { key: 'ArrowLeft', currentTarget: buttons[0], preventDefault },
        ids,
        0,
        (id) => {
          selected = id;
        }
      );
      expect(selected).toBe('tab-c');
      expect(activeEl).toBe(buttons[2]);

      handleRovingTabKeyDown(
        { key: 'ArrowRight', currentTarget: buttons[2], preventDefault },
        ids,
        2,
        (id) => {
          selected = id;
        }
      );
      expect(selected).toBe('tab-a');
      expect(activeEl).toBe(buttons[0]);

      handleRovingTabKeyDown({ key: 'End', currentTarget: buttons[0], preventDefault }, ids, 0, (id) => {
        selected = id;
      });
      expect(selected).toBe('tab-c');
      expect(activeEl).toBe(buttons[2]);
      expect(preventDefault).toHaveBeenCalledTimes(3);

      const attrs = new Map<string, string>();
      const triggerBtn = {
        isConnected: true,
        focus() {
          activeEl = triggerBtn;
        },
      } as unknown as HTMLElement;
      const innerInput = {
        isConnected: true,
        focus() {
          activeEl = innerInput;
        },
      } as unknown as HTMLElement;

      let isOpen = false;
      const dialog = Object.assign(new EventTarget(), {
        contains: (el: unknown) => el === dialog || el === innerInput,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        hasAttribute: (k: string) => attrs.has(k),
        removeAttribute: (k: string) => attrs.delete(k),
        getAnimations: () => [],
        close() {
          isOpen = false;
          activeEl = bodyObj;
          dialog.dispatchEvent(new Event('close'));
        },
      }) as unknown as HTMLDialogElement;
      Object.defineProperty(dialog, 'open', { configurable: true, get: () => isOpen });

      let closedCount = 0;
      const detach = attachDialogLightDismissFallback(dialog, () => {
        closedCount += 1;
      });

      triggerBtn.focus();
      rememberDialogTrigger(dialog, triggerBtn);
      isOpen = true;
      innerInput.focus();
      expect(activeEl).toBe(innerInput);

      await closeDialogSmoothly(dialog);
      expect(activeEl).toBe(triggerBtn);

      triggerBtn.focus();
      rememberDialogTrigger(dialog, triggerBtn);
      isOpen = true;
      innerInput.focus();
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(closedCount).toBe(1);
      expect(activeEl).toBe(triggerBtn);

      detach();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.HTMLDialogElement = prevDialogCtor;
    }

    const tsxFiles = walkTsx(join(process.cwd(), 'src'));
    const unlabeledIconButtons: string[] = [];
    const incompleteTablists: string[] = [];
    const btnRe =
      /<button\b((?:[^>"']|"[^"]*"|'[^']*'|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})*)>([\s\S]*?)<\/button>/g;
    const tlRe = /role=["']tablist["']/g;

    for (const f of tsxFiles) {
      const rel = relative(process.cwd(), f);
      const src = readFileSync(f, 'utf8');

      for (const m of src.matchAll(btnRe)) {
        const attrs = m[1];
        const inner = m[2].trim();
        const line = src.slice(0, m.index ?? 0).split('\n').length;
        const stripped = inner
          .replace(/<[A-Z][A-Za-z0-9.]*\b[^>]*\/>/g, '')
          .replace(/\{[\s\S]*?\}/g, (expr) => {
            const cleaned = expr.replace(/<[A-Z][A-Za-z0-9.]*\b[^>]*\/>/g, '');
            if (
              /[A-Za-z0-9_]+\.[A-Za-z0-9_]+|['"][^'"]+['"]/.test(cleaned) &&
              !/className|style|color|var\(/.test(cleaned)
            ) {
              return expr;
            }
            return /^[\s{}?:()!&|=<>a-zA-Z0-9_.'"-]*$/.test(cleaned) &&
              !/\b(label|title|text|name)\b/i.test(cleaned)
              ? ''
              : expr;
          })
          .trim();
        if (stripped === '' && !/aria-label(?:ledby)?=/.test(attrs)) {
          unlabeledIconButtons.push(`${rel}:${line}`);
        }
      }

      for (const m of src.matchAll(tlRe)) {
        const idx = m.index ?? 0;
        const line = src.slice(0, idx).split('\n').length;
        const windowText = src.slice(Math.max(0, idx - 200), Math.min(src.length, idx + 1600));
        const hasAriaLabel = /aria-label(?:ledby)?=/.test(
          src.slice(Math.max(0, idx - 120), Math.min(src.length, idx + 240))
        );
        const hasKeyboard = /handleRovingTabKeyDown|ArrowRight/.test(windowText);
        const hasTabIndex = /tabIndex=/.test(windowText);
        if (!hasAriaLabel || !hasKeyboard || !hasTabIndex) {
          incompleteTablists.push(`${rel}:${line}`);
        }
      }
    }

    expect(unlabeledIconButtons).toEqual([]);
    expect(incompleteTablists).toEqual([]);
  });
});
