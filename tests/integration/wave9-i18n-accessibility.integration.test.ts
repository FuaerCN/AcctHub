import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRequestLocale, translateApiErrorMessage } from '@shared/constants/error-codes';
import { matchSupportedLocale, normalizeLocale, resolveLocalizedField } from '@shared/domain/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { DemoCashierModal } from '../../src/components/DemoCashierModal';
import { Header } from '../../src/components/Header';
import { I18nProvider } from '../../src/i18n';
import { en } from '../../src/i18n/locales/en';
import { ja } from '../../src/i18n/locales/ja';
import { ko } from '../../src/i18n/locales/ko';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import { zhTW } from '../../src/i18n/locales/zh-TW';
import { rewriteHtmlWithTenantSeo } from '../../worker/infra/seo';
import { createTestApp } from './helpers/test-app';

describe('Wave 9 五语种国际化与无障碍交互细节对抗回归', () => {
  it('1. RFC 9110 Accept-Language q 权重协商与繁体中文 BCP-47 子标签精确归一化', () => {
    // Safari / iOS / macOS 繁体子标签不再误判为简体中文
    expect(normalizeLocale('zh-Hant-TW')).toBe('zh-TW');
    expect(normalizeLocale('zh-Hant-HK')).toBe('zh-TW');
    expect(normalizeLocale('zh-Hant-MO')).toBe('zh-TW');
    expect(normalizeLocale('zh_TW')).toBe('zh-TW');
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(matchSupportedLocale('fr-FR')).toBeNull();

    // Accept-Language 多语种回退与 q 权重降序协商
    expect(resolveRequestLocale(new Headers({ 'Accept-Language': 'fr-FR, en-US;q=0.8, zh-CN;q=0.5' }))).toBe(
      'en'
    );
    expect(resolveRequestLocale(new Headers({ 'Accept-Language': 'en-US;q=0.4, ja-JP;q=0.9' }))).toBe('ja');
    expect(resolveRequestLocale(new Headers({ 'Accept-Language': 'en-US;q=0, ko-KR;q=0.8' }))).toBe('ko');
    expect(resolveRequestLocale(new Headers({ 'Accept-Language': 'zh-Hant-HK, en;q=0.8' }))).toBe('zh-TW');
    // X-Lang 显式请求头优先级高于 Accept-Language
    expect(
      resolveRequestLocale(new Headers({ 'X-Lang': 'ko', 'Accept-Language': 'ja-JP, en-US;q=0.9' }))
    ).toBe('ko');

    // 动态分类/商品字段非中文语种（ja / ko）优先回退英文译文而非简体中文
    expect(
      resolveLocalizedField({
        locale: 'ja',
        baseZh: '开发者算力',
        legacyEn: 'Developer Compute',
        field: 'title',
      })
    ).toBe('Developer Compute');
  });

  it('2. 全站 24 组 5 语种字典（16,800+ 词条）键值零缺失、英文/韩文零汉字泄漏且命名空间 Loader 零内联抖动', async () => {
    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    const rootDicts: Record<(typeof locales)[number], Record<string, string>> = {
      'zh-CN': zhCN as unknown as Record<string, string>,
      'zh-TW': zhTW as unknown as Record<string, string>,
      en: en as unknown as Record<string, string>,
      ja: ja as unknown as Record<string, string>,
      ko: ko as unknown as Record<string, string>,
    };

    const verifyPair = (ns: string, dicts: Record<(typeof locales)[number], Record<string, string>>) => {
      const baseKeys = Object.keys(dicts['zh-CN']).sort();
      for (const loc of locales) {
        const keys = Object.keys(dicts[loc]).sort();
        expect(keys, `${ns}[${loc}] keys mismatch`).toEqual(baseKeys);
        if (loc === 'en' || loc === 'ko') {
          for (const k of keys) {
            expect(dicts[loc][k], `${ns}[${loc}].${k} leaked CJK`).not.toMatch(/[\u4e00-\u9fff]/);
          }
        }
      }
      return baseKeys.length;
    };

    let totalKeys = verifyPair('root', rootDicts);
    const nsRoot = join(process.cwd(), 'src', 'i18n', 'namespaces');
    for (const ns of readdirSync(nsRoot).sort()) {
      const indexCode = readFileSync(join(nsRoot, ns, 'index.ts'), 'utf8');
      expect(indexCode, `${ns}/index.ts must not inline loaders literal in useNamespace`).not.toMatch(
        /useNamespace\([^,]+,\s*\{/
      );

      const loaded = {} as Record<(typeof locales)[number], Record<string, string>>;
      for (const loc of locales) {
        const mod = (await import(`../../src/i18n/namespaces/${ns}/${loc}.ts`)) as Record<string, unknown>;
        const dict = Object.values(mod).find((v) => v && typeof v === 'object') as Record<string, string>;
        loaded[loc] = dict;
      }
      totalKeys += verifyPair(ns, loaded);
    }

    expect(totalKeys).toBeGreaterThan(3350);
  });

  it('3. 后端全局异常与边缘 HTML 按请求语种返回 5 语种错误、Content-Language、error_zh 与 <html lang>', async () => {
    // 新增口令/2FA/卡密/限流错误模式 5 语种覆盖校验
    expect(
      translateApiErrorMessage('访问口令长度不能超过 64 个字符', 'VALIDATION_ERROR', 'ja', 400)
    ).toContain('64');
    expect(translateApiErrorMessage('两步动态验证码不正确，请重新输入', 'UNAUTHORIZED', 'ko', 401)).toContain(
      '2단계'
    );

    // 边缘 HTML <html lang> 动态重写校验
    const rewrittenJa = rewriteHtmlWithTenantSeo(
      '<!doctype html><html lang="zh-CN"><head><title>Old</title></head><body></body></html>',
      {
        title: 'Store',
        description: 'Desc',
        url: 'https://shop.example.com/',
        ogImage: '',
        faviconUrl: '',
        themeAccent: '',
      },
      'ja'
    );
    expect(rewrittenJa).toContain('<html lang="ja">');

    // 真实 Worker 路由抛出 AppError 及未授权域名 HTML 时返回 5 语种 Content-Language 与 error_zh
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    try {
      const overlongCode = 'x'.repeat(70);
      const res = await ctx.request('/api/storefront/products/1', {
        headers: {
          Host: 'main.accthub.example',
          'Accept-Language': 'fr-FR, ja-JP;q=0.9, en-US;q=0.7',
          'X-Product-Access-Code': overlongCode,
        },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('Content-Language')).toBe('ja');
      const body = (await res.json()) as { error: string; error_zh?: string; code: string };
      expect(body.error).toContain('64');
      expect(body.error).toContain('アクセスパスコード');
      expect(body.error_zh).toBe('访问口令长度不能超过 64 个字符');

      const unauthHtmlRes = await ctx.request('https://rogue-domain.example/', {
        headers: {
          Host: 'rogue-domain.example',
          'Accept-Language': 'ko-KR, en;q=0.8',
        },
      });
      expect(unauthHtmlRes.status).toBe(403);
      expect(unauthHtmlRes.headers.get('Content-Language')).toBe('ko');
      const unauthHtml = await unauthHtmlRes.text();
      expect(unauthHtml).toContain('<html lang="ko">');
      expect(unauthHtml).toContain('403 · 승인되지 않은 도메인');
    } finally {
      ctx.close();
    }
  });

  it('4. 原生 Top-Layer <dialog> 收银台、Header aria-current="page" 与 Skip-Link 无障碍语义完备', () => {
    expect(zhCN.skipToMain).toBeTruthy();
    expect(en.skipToMain).toBe('Skip to main content');
    expect(ja.skipToMain).toContain('スキップ');
    expect(ko.skipToMain).toContain('건너뛰기');

    const modalHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(DemoCashierModal, {
          open: true,
          amount: 29.9,
          productTitle: 'Claude Pro',
          specName: 'Monthly',
          quantity: 1,
          contactEmail: 'buyer@example.com',
          submitting: false,
          onCancel: () => undefined,
          onConfirmPay: () => undefined,
        })
      )
    );
    expect(modalHtml).toContain('<dialog');
    expect(modalHtml).toContain('aria-labelledby="demo-cashier-title"');
    expect(modalHtml).toContain('aria-pressed="true"');
    expect(modalHtml).toContain('aria-pressed="false"');

    const queryClient = new QueryClient();
    const headerHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          I18nProvider,
          null,
          createElement(
            MemoryRouter,
            { initialEntries: ['/orders'] },
            createElement(Header, {
              bootstrap: null,
              user: null,
              unreadAnnouncementCount: 2,
              onOpenSearch: () => undefined,
              onOpenAuth: () => undefined,
              onOpenAnnouncements: () => undefined,
              onLogout: () => undefined,
            })
          )
        )
      )
    );
    expect(headerHtml).toContain('aria-current="page"');
    expect(headerHtml).toContain('data-testid="header-locale-select"');
  });
});
