import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';
import { buildMultilingualErrorPatterns } from '../../shared/constants/error-patterns';
import { FormValidationHost } from '../../src/components/FormValidationHost';
import { ToastHost } from '../../src/components/ToastHost';
import { en } from '../../src/i18n/locales/en';
import { ja } from '../../src/i18n/locales/ja';
import { ko } from '../../src/i18n/locales/ko';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import { zhTW } from '../../src/i18n/locales/zh-TW';
import { ERROR_MESSAGE_PATTERN } from '../../src/i18n/toast-keywords';
import { closeDialogSmoothly, openDialogModal } from '../../src/lib/uiHelpers';

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsx(full));
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

describe('Wave 43：5 语种运维错误全量对齐、持久化 ARIA Live Region 与冷启动焦点还原对抗', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('1. 5 语种根字典与全部 23 个分片命名空间键对称、占位符一致且 en/ko 零汉字残留', async () => {
    const rootBaseKeys = Object.keys(zhCN).sort();
    const rootDicts = { 'zh-TW': zhTW, en, ja, ko } as const;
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

    for (const [loc, dict] of Object.entries(rootDicts)) {
      expect(Object.keys(dict).sort(), `根字典键不对称: ${loc}`).toEqual(rootBaseKeys);
      for (const k of rootBaseKeys) {
        const baseVal = zhCN[k as keyof typeof zhCN];
        const val = dict[k as keyof typeof dict];
        if (baseVal.trim().length > 0) {
          expect(val.trim().length, `根字典空串: ${loc}.${k}`).toBeGreaterThan(0);
        }
        expect(extractVars(val), `根字典占位符不一致: ${loc}.${k}`).toBe(extractVars(baseVal));
      }
    }
    for (const k of rootBaseKeys) {
      expect(en[k as keyof typeof en], `根字典 en 残留汉字: ${k}`).not.toMatch(/[\u4e00-\u9fff]/);
      expect(ko[k as keyof typeof ko], `根字典 ko 残留汉字: ${k}`).not.toMatch(/[\u4e00-\u9fff]/);
    }

    const nsRoot = join(process.cwd(), 'src/i18n/namespaces');
    const nsDirs = readdirSync(nsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(nsDirs.length).toBeGreaterThanOrEqual(23);
  });

  it('2. Wave 36–41 新增 32 条供应链/域名/OAuth/SSO/工单升级/支付恢复错误 5 语种精准对齐与 Toast 语义识别', () => {
    const patterns = buildMultilingualErrorPatterns({} as never);
    expect(patterns.length).toBeGreaterThanOrEqual(140);

    const cases: Array<[string, string, number, string, string[]?]> = [
      [
        '分站私有商品订单仅支持所属分站人工售后，不可调用主站上游货源换新',
        'FORBIDDEN',
        403,
        'storefront-private products',
      ],
      ['该工单已结单或已关闭，已中止售后换新采购', 'CONFLICT', 409, 'aborted'],
      ['换新采购锁定失败，请核对原工单', 'CONFLICT', 409, 'lock replacement procurement'],
      ['上游补采换新失败', 'UPSTREAM_ERROR', 502, 'Upstream replacement procurement failed'],
      ['预拉卡密失败', 'UPSTREAM_ERROR', 502, 'pre-pull credentials'],
      ['主动查单失败', 'UPSTREAM_ERROR', 502, 'Active upstream order poll failed'],
      ['换新尚未交付', 'CONFLICT', 409, 'not been delivered yet'],
      ['原订单当前无法补发邮件', 'CONFLICT', 409, 'cannot be resent'],
      ['上游采购记录不存在', 'NOT_FOUND', 404, 'Upstream procurement record not found'],
      ['该域名已在您的绑定列表中', 'CONFLICT', 409, 'already in your bound domain list'],
      ['未找到该绑定域名记录', 'NOT_FOUND', 404, 'Domain binding record not found'],
      ['未找到该域名绑定记录', 'NOT_FOUND', 404, 'Domain binding record not found'],
      ['该域名授权已过期，请联系平台续期后再触发校验', 'FORBIDDEN', 403, 'domain authorization has expired'],
      [
        '该域名授权已过期，请先续期或重新批准授权，不可直接同步覆盖状态',
        'CONFLICT',
        409,
        'Renew or re-approve',
      ],
      [
        '已保存域名，但调用 Cloudflare for SaaS 时发生异常重定向，已安全中止。',
        'UPSTREAM_ERROR',
        502,
        'unexpected redirect',
      ],
      [
        '已保存域名，但调用 Cloudflare for SaaS 失败：HTTP 503',
        'UPSTREAM_ERROR',
        502,
        'Cloudflare for SaaS provisioning failed: HTTP 503',
        ['HTTP 503'],
      ],
      ['该邮箱正在注册中，请稍后重试登录', 'CONFLICT', 409, 'currently being registered'],
      ['第三方授权登录失败', 'UNAUTHORIZED', 401, 'Third-party OAuth sign-in failed'],
      ['未找到该第三方绑定记录', 'NOT_FOUND', 404, 'Third-party account binding not found'],
      ['您尚未开通活跃代理分站，无法签发分站免登票据', 'FORBIDDEN', 403, 'single sign-on ticket'],
      ['该账户不再具备当前分站站长权限', 'FORBIDDEN', 403, 'no longer holds owner privileges'],
      ['对应会员账号不存在', 'NOT_FOUND', 404, 'Account not found'],
      ['该工单已升级转交平台总控，请勿重复提交', 'CONFLICT', 409, 'already been escalated'],
      ['订单不存在或非本店成交订单', 'NOT_FOUND', 404, 'does not belong to this storefront'],
      ['工单不存在或非本店工单', 'NOT_FOUND', 404, 'does not belong to this storefront'],
      ['保存分站发卡邮箱配置失败', 'INTERNAL_ERROR', 500, 'save storefront delivery email'],
      ['履约失败，已自动取消扣款', 'INTERNAL_ERROR', 500, 'automatically reversed'],
      ['余额订单已交给后台恢复，请查询原订单', 'CONFLICT', 409, 'queued for background recovery'],
      ['此支付单不允许在当前环境履约', 'FORBIDDEN', 403, 'cannot be fulfilled in the current environment'],
      ['支付履约租约已失效', 'CONFLICT', 409, 'lease has expired'],
      ['异步支付单关联订单不存在（ORD-W43-8821）', 'NOT_FOUND', 404, 'ORD-W43-8821', ['ORD-W43-8821']],
      ['订单履约状态已变更', 'CONFLICT', 409, 'fulfillment state has changed'],
      ['钱包充值入账条件未满足', 'CONFLICT', 409, 'Settlement preconditions'],
    ];

    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    for (const [zhRaw, code, status, expectedEnSub, dynamicTokens = []] of cases) {
      const enText = translateApiErrorMessage(zhRaw, code, 'en', status);
      expect(enText, `en 译文未命中: ${zhRaw}`).toContain(expectedEnSub);
      expect(enText, `en 译文残留汉字: ${zhRaw}`).not.toMatch(/[\u4e00-\u9fff]/);

      for (const loc of locales) {
        const localized = translateApiErrorMessage(zhRaw, code, loc, status);
        expect(localized.trim().length, `空译文: ${loc} -> ${zhRaw}`).toBeGreaterThan(0);
        if (loc === 'ko') {
          expect(localized, `ko 译文残留汉字: ${zhRaw}`).not.toMatch(/[\u4e00-\u9fff]/);
        }
        for (const token of dynamicTokens) {
          expect(localized, `动态参数丢失: ${loc} -> ${zhRaw}`).toContain(token);
        }
        expect(ERROR_MESSAGE_PATTERN.test(localized), `Toast 错语词表未覆盖 [${loc}]: ${localized}`).toBe(
          true
        );
      }
    }
  });

  it('3. ToastHost 与 FormValidationHost 空态持久化挂载 WCAG 4.1.3 Live Region', () => {
    const toastHtml = renderToStaticMarkup(createElement(ToastHost));
    expect(toastHtml).toContain('aria-live="polite"');
    expect(toastHtml).toContain('aria-atomic="false"');

    const validationHtml = renderToStaticMarkup(createElement(FormValidationHost));
    expect(validationHtml).toContain('role="alert"');
    expect(validationHtml).toContain('aria-live="assertive"');
    expect(validationHtml).toContain('aria-atomic="true"');

    const formValSrc = readFileSync(join(process.cwd(), 'src/components/FormValidationHost.tsx'), 'utf8');
    expect(formValSrc).toContain("target.removeAttribute('aria-invalid')");
    expect(formValSrc).toContain('attachDescribedBy(target, VALIDATION_BUBBLE_ID)');
    expect(formValSrc).toContain('detachDescribedBy(target, VALIDATION_BUBBLE_ID)');
  });

  it('4. openDialogModal 在 Safari/冷启动场景下通过显式触发记录与关闭还原焦点', async () => {
    const focusSpy = vi.fn();
    const triggerEl = {
      isConnected: true,
      focus: focusSpy,
    } as unknown as HTMLElement;

    let isOpen = false;
    const dialogEl = {
      get open() {
        return isOpen;
      },
      contains: (node: unknown) => node === dialogEl,
      showModal: () => {
        isOpen = true;
      },
      close: () => {
        isOpen = false;
      },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      hasAttribute: () => true,
      getAnimations: () => [],
    } as unknown as HTMLDialogElement;

    vi.stubGlobal('window', { CSS: { supports: () => false } });
    vi.stubGlobal('document', {
      activeElement: dialogEl,
      body: {},
      documentElement: {},
    });

    openDialogModal(dialogEl, triggerEl);
    expect(dialogEl.open).toBe(true);

    await closeDialogSmoothly(dialogEl);
    expect(dialogEl.open).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it('5. 全站 TSX 静态红线：所有 target="_blank" 外链均具备 rel="noopener"', () => {
    const tsxFiles = walkTsx(join(process.cwd(), 'src'));
    const violations: string[] = [];

    for (const file of tsxFiles) {
      const content = readFileSync(file, 'utf8');
      for (const m of content.matchAll(/<a\b([\s\S]*?)>/g)) {
        const attrs = m[1];
        if (/target=["']_blank["']/.test(attrs) && !/noopener/.test(attrs)) {
          const line = content.slice(0, m.index).split('\n').length;
          violations.push(`${relative(process.cwd(), file)}:${line}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
