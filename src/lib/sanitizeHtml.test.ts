import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSafeNavigateUrl, sanitizeSafeRedirectPath } from './navigation';
import { normalizeRichContent, safeSetHTML } from './sanitizeHtml';

type MockAttrNode = {
  attrs: Record<string, string>;
  target?: string;
  rel?: string;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
};

function makeAttrNode(attrs: Record<string, string>): MockAttrNode {
  return {
    attrs: { ...attrs },
    getAttribute(name: string) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    removeAttribute(name: string) {
      delete this.attrs[name];
    },
  };
}

describe('sanitizeSafeRedirectPath & isSafeNavigateUrl', () => {
  it('允许安全的站内相对路径并保留合法 query 与 hash', () => {
    expect(sanitizeSafeRedirectPath('/agent')).toBe('/agent');
    expect(sanitizeSafeRedirectPath('/item/12?spec=pro#faq')).toBe('/item/12?spec=pro#faq');
    expect(sanitizeSafeRedirectPath('  /account/orders?page=2  ')).toBe('/account/orders?page=2');
  });

  it('拦截协议相对 //evil.com、反斜杠 /\\evil.com、外链与控制字符', () => {
    expect(sanitizeSafeRedirectPath('//evil.com/phish')).toBe('/');
    expect(sanitizeSafeRedirectPath('/\\evil.com/phish')).toBe('/');
    expect(sanitizeSafeRedirectPath('https://evil.com/steal')).toBe('/');
    expect(sanitizeSafeRedirectPath('javascript:alert(1)')).toBe('/');
    expect(sanitizeSafeRedirectPath('/agent\nLocation: https://evil.com')).toBe('/');
    expect(sanitizeSafeRedirectPath('', '/account')).toBe('/account');
    expect(sanitizeSafeRedirectPath(null, '//bad.example')).toBe('/');
  });

  it('isSafeNavigateUrl 仅允许 https/http 外链与安全站内路径', () => {
    expect(isSafeNavigateUrl('https://pay.example.com/checkout?id=1')).toBe(true);
    expect(isSafeNavigateUrl('http://localhost:8787/pay')).toBe(true);
    expect(isSafeNavigateUrl('/orders?q=AHQ-1')).toBe(true);

    expect(isSafeNavigateUrl('//evil.com/pay')).toBe(false);
    expect(isSafeNavigateUrl('/\\evil.com/pay')).toBe(false);
    expect(isSafeNavigateUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeNavigateUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeNavigateUrl('ftp://files.example.com/a')).toBe(false);
    expect(isSafeNavigateUrl('   ')).toBe(false);
  });
});

describe('normalizeRichContent & safeSetHTML', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('normalizeRichContent 仅将 http(s) Markdown 链接转为安全外链', () => {
    const md = '[安全链接](https://example.com) 与 [危险](javascript:alert(1)) 与 [相对](//evil.com)';
    const html = normalizeRichContent(md);
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">安全链接</a>'
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="//evil.com"');
  });

  it('safeSetHTML 拦截 a[href] 协议相对路径 //evil.com 与危险 img[src]', async () => {
    const anchors = [
      makeAttrNode({ href: '//evil.com/steal' }),
      makeAttrNode({ href: '/\\evil.com/steal' }),
      makeAttrNode({ href: 'javascript:alert(1)' }),
      makeAttrNode({ href: '/item/1\u0000' }),
      makeAttrNode({ href: 'https://docs.example.com/guide' }),
      makeAttrNode({ href: '/help#warranty' }),
    ];
    const images = [
      makeAttrNode({ src: '//evil.com/tracker.png' }),
      makeAttrNode({ src: 'data:image/svg+xml;base64,PHN2Zz4=' }),
      makeAttrNode({ src: 'javascript:alert(1)' }),
      makeAttrNode({ src: 'data:image/png;base64,iVBORw0KGgo=' }),
      makeAttrNode({ src: '/assets/logo.png' }),
    ];

    const setHTMLMock = vi.fn();
    vi.stubGlobal('Element', { prototype: { setHTML: setHTMLMock } });

    const mockEl = {
      innerHTML: '',
      setHTML: setHTMLMock,
      querySelectorAll: (selector: string) => (selector.startsWith('a') ? anchors : images),
    } as unknown as HTMLElement;

    await safeSetHTML(mockEl, '<p>test</p>');

    expect(setHTMLMock).toHaveBeenCalledTimes(1);
    expect(anchors[0].getAttribute('href')).toBeNull();
    expect(anchors[1].getAttribute('href')).toBeNull();
    expect(anchors[2].getAttribute('href')).toBeNull();
    expect(anchors[3].getAttribute('href')).toBeNull();
    expect(anchors[4].getAttribute('href')).toBe('https://docs.example.com/guide');
    expect(anchors[4].rel).toBe('noopener noreferrer');
    expect(anchors[4].target).toBe('_blank');
    expect(anchors[5].getAttribute('href')).toBe('/help#warranty');

    expect(images[0].getAttribute('src')).toBeNull();
    expect(images[1].getAttribute('src')).toBeNull();
    expect(images[2].getAttribute('src')).toBeNull();
    expect(images[3].getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(images[4].getAttribute('src')).toBe('/assets/logo.png');
  });

  it('原生 Element.setHTML 抛错时自动回退至 DOMPurify', async () => {
    const sanitizeMock = vi.fn((input: string) => `purified:${input}`);
    vi.doMock('dompurify', () => ({ default: { sanitize: sanitizeMock } }));

    const failingSetHTML = vi.fn(() => {
      throw new TypeError('Unsupported sanitizer options');
    });
    vi.stubGlobal('Element', { prototype: { setHTML: failingSetHTML } });

    const { safeSetHTML: freshSafeSetHTML } = await import('./sanitizeHtml');
    const mockEl = {
      innerHTML: '',
      setHTML: failingSetHTML,
      querySelectorAll: () => [],
    } as unknown as HTMLElement;

    await freshSafeSetHTML(mockEl, '<p>hello</p>');

    expect(failingSetHTML).toHaveBeenCalledTimes(1);
    expect(sanitizeMock).toHaveBeenCalledTimes(1);
    expect(mockEl.innerHTML).toBe('purified:<p>hello</p>');
  });
});
