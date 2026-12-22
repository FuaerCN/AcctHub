import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commonModalsZhCN } from '../i18n/namespaces/common-modals/zh-CN';
import { oauthZhCN } from '../i18n/namespaces/oauth/zh-CN';
import { isSafeNavigateUrl, sanitizeSafeRedirectPath } from '../lib/navigation';

const navigateMock = vi.fn();
const exchangeOAuthMock = vi.fn();
const exchangeSsoMock = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock('react-router-dom', async (load) => {
  const actual = await load<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => navigateMock,
    useSearchParams: () => [mockSearchParams, vi.fn()] as const,
  };
});

vi.mock('../i18n/namespaces/common-modals', () => ({
  useCommonModalsI18n: () => commonModalsZhCN,
}));

vi.mock('../i18n/namespaces/oauth', () => ({
  useOAuthI18n: () => oauthZhCN,
}));

vi.mock('../queries/oauth.queries', () => ({
  useExchangeOAuthMutation: () => ({ mutateAsync: exchangeOAuthMock }),
}));

vi.mock('../queries/storefront.queries', () => ({
  useExchangeSsoMutation: () => ({ mutateAsync: exchangeSsoMock }),
}));

describe('OAuthCallbackPage & SsoCallbackPage 重定向安全与国际化', () => {
  afterEach(() => {
    navigateMock.mockReset();
    exchangeOAuthMock.mockReset();
    exchangeSsoMock.mockReset();
    mockSearchParams = new URLSearchParams();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('SsoCallbackPage 使用 5 语种字典加载提示而不含硬编码英文', async () => {
    const { SsoCallbackPage } = await import('./SsoCallbackPage');
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SsoCallbackPage onSuccess={vi.fn()} />
      </MemoryRouter>
    );
    expect(html).toContain(commonModalsZhCN.ssoSigningInHint);
    expect(html).not.toContain('Signing in to your store domain...');
  });

  it('OAuthCallbackPage 与 SsoCallbackPage 对 //evil.com 等开放重定向回退到安全路径', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    expect(sanitizeSafeRedirectPath('//evil.com/steal', '/')).toBe('/');
    expect(sanitizeSafeRedirectPath('/\\evil.com/steal', '/agent')).toBe('/agent');
    expect(isSafeNavigateUrl('javascript:alert(1)')).toBe(false);

    vi.doMock('react', async (load) => {
      const react = await load<typeof import('react')>();
      return {
        ...react,
        // 在静态测试中触发一次 useEffect 验证真实异步回调跳转安全清洗
        useEffect: (effect: () => undefined | (() => void)) => {
          effect();
        },
      };
    });

    mockSearchParams = new URLSearchParams('ticket=oauth_evil_ticket');
    exchangeOAuthMock.mockResolvedValueOnce({
      token: 'jwt_oauth',
      action: 'login',
      redirect_path: '//evil.com/phish',
      user: { id: 1, email: 'a@b.com', display_name: 'A', role: 'user', balance: 0 },
    });
    const { OAuthCallbackPage } = await import('./OAuthCallbackPage');
    renderToStaticMarkup(
      <MemoryRouter>
        <OAuthCallbackPage onSuccess={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(navigateMock).toHaveBeenCalledWith('/', { replace: true });

    navigateMock.mockReset();
    mockSearchParams = new URLSearchParams('ticket=sso_evil_ticket');
    exchangeSsoMock.mockResolvedValueOnce({
      token: 'jwt_sso',
      redirect_path: '/\\evil.com/steal',
      user: { id: 2, email: 'b@b.com', display_name: 'B', role: 'agent', balance: 10 },
    });
    const { SsoCallbackPage } = await import('./SsoCallbackPage');
    renderToStaticMarkup(
      <MemoryRouter>
        <SsoCallbackPage onSuccess={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(navigateMock).toHaveBeenCalledWith('/agent', { replace: true });
  });
});
