import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { authApi } from '../api/auth.api';
import { commonModalsEn } from '../i18n/namespaces/common-modals/en';
import { commonModalsJa } from '../i18n/namespaces/common-modals/ja';
import { commonModalsKo } from '../i18n/namespaces/common-modals/ko';
import { type CommonModalsDict, commonModalsZhCN } from '../i18n/namespaces/common-modals/zh-CN';
import { commonModalsZhTW } from '../i18n/namespaces/common-modals/zh-TW';
import type { BootstrapPayload } from '../types';
import { AuthModal } from './AuthModal';

const { useDictionary, modeState } = vi.hoisted(() => ({
  useDictionary: vi.fn<() => CommonModalsDict>(),
  modeState: { initial: 'register' as 'login' | 'register' | 'forgot' },
}));

vi.mock('../i18n/namespaces/common-modals', () => ({ useCommonModalsI18n: useDictionary }));

vi.mock('react', async (load) => {
  const react = await load<typeof import('react')>();
  return {
    ...react,
    useState: (initial: unknown) => react.useState(initial === 'login' ? modeState.initial : initial),
  };
});

beforeEach(() => {
  modeState.initial = 'register';
});

const storefront: BootstrapPayload = {
  settings: { brand_name: 'Test Store' },
  tenant: {
    isSubAgent: false,
    agentId: null,
    slug: null,
    brandName: null,
    brandTagline: null,
    markupPercent: 0,
    commissionRate: 0,
  },
  groups: [],
  counts: { featured: 0, all: 0 },
  announcements: [],
  payment_methods: [],
};

function renderRegistration(bootstrap: BootstrapPayload | undefined) {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthModal open bootstrap={bootstrap} onClose={vi.fn()} onSuccess={vi.fn()} />
    </QueryClientProvider>
  );
  return {
    label: html.match(/<button[^>]*\btype="submit"[^>]*>([^<]*)<\/button>/)?.[1],
    subtitle: html.match(/<h2[^>]*id="auth-dialog-title"[^>]*>[^<]*<\/h2><p[^>]*>([^<]*)<\/p>/)?.[1],
  };
}

const locales = [
  { locale: 'zh-CN', dictionary: commonModalsZhCN, submitLabel: '注册', sandboxLabel: '沙盒' },
  { locale: 'zh-TW', dictionary: commonModalsZhTW, submitLabel: '註冊', sandboxLabel: '沙箱' },
  { locale: 'en', dictionary: commonModalsEn, submitLabel: 'Register', sandboxLabel: 'sandbox' },
  { locale: 'ja', dictionary: commonModalsJa, submitLabel: '登録', sandboxLabel: 'サンドボックス' },
  { locale: 'ko', dictionary: commonModalsKo, submitLabel: '회원가입', sandboxLabel: '샌드박스' },
];

it.each(locales)('[B52] $locale 注册按钮只显示注册，赠金说明取自公开注册权益', (locale) => {
  useDictionary.mockReturnValue(locale.dictionary);

  for (const bootstrap of [undefined, storefront, { ...storefront, registration: { welcome_credit: 0 } }]) {
    const form = renderRegistration(bootstrap);
    expect(form.label).toBe(locale.submitLabel);
    expect(form.subtitle).toBe(locale.dictionary.authRegisterSub);
    expect(form.subtitle).not.toContain('¥');
  }

  const sandbox = renderRegistration({ ...storefront, registration: { welcome_credit: 37 } });
  expect(sandbox.label).toBe(locale.submitLabel);
  expect(sandbox.subtitle).toMatch(/¥\s*37/);
  expect(sandbox.subtitle).toContain(locale.sandboxLabel);
});

it('分站开启邀请有礼时渲染推荐码输入框，关闭时隐藏', () => {
  useDictionary.mockReturnValue(commonModalsZhCN);
  const enabledHtml = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthModal
        open
        bootstrap={{
          ...storefront,
          settings: { brand_name: 'Sub Store', affiliate_enabled: '1' },
          tenant: { ...storefront.tenant, isSubAgent: true, agentId: 1, slug: 'sub' },
        }}
        onClose={vi.fn()}
        onSuccess={vi.fn()}
      />
    </QueryClientProvider>
  );
  expect(enabledHtml).toContain('id="auth-ref-code"');

  const disabledHtml = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthModal
        open
        bootstrap={{
          ...storefront,
          settings: { brand_name: 'Sub Store', affiliate_enabled: '0' },
          tenant: { ...storefront.tenant, isSubAgent: true, agentId: 1, slug: 'sub' },
        }}
        onClose={vi.fn()}
        onSuccess={vi.fn()}
      />
    </QueryClientProvider>
  );
  expect(disabledHtml).not.toContain('id="auth-ref-code"');
});

it('忘记密码模式强制 8 位密码长度并渲染验证码标签', () => {
  useDictionary.mockReturnValue(commonModalsZhCN);
  modeState.initial = 'forgot';
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthModal open bootstrap={storefront} onClose={vi.fn()} onSuccess={vi.fn()} />
    </QueryClientProvider>
  );
  expect(html).toContain('minLength="8"');
  expect(html).toContain(commonModalsZhCN.authPassHint8);
  expect(html).toContain('for="auth-reset-code"');
  expect(html).toContain('id="auth-reset-code"');
});

it('forgotPassword 兼容 { ok, message } 返回值且旧会话 logout 失败不阻断', async () => {
  const fetchSpy = vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/forgot-password')) {
      return new Response(JSON.stringify({ ok: true, message: 'sent' }), { status: 200 });
    }
    if (url.includes('/api/auth/logout')) {
      return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchSpy);
  try {
    const forgotRes = await authApi.forgotPassword('user@example.com');
    expect(forgotRes).toEqual({ ok: true, message: 'sent' });
    await expect(authApi.logout('expired-token').catch(() => 'ignored')).resolves.toBe('ignored');
  } finally {
    vi.unstubAllGlobals();
  }
});
