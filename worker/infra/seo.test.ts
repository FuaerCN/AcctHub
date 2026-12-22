import { describe, expect, it } from 'vitest';
import { rewriteHtmlWithTenantSeo, sanitizeSafeMediaUrl } from './seo';

describe('seo html rewriting and media url sanitization', () => {
  it('rewrites title, meta, og tags and favicon safely without replacement pattern injection', () => {
    const html = `<!doctype html>
<html>
<head>
  <title>Default</title>
  <meta name="description" content="old" />
  <meta property="og:title" content="old" />
  <meta property="og:description" content="old" />
  <meta property="og:url" content="https://old.example.com/" />
</head>
<body><div id="root">SENTINEL_AFTER_MATCH</div></body>
</html>`;

    const rewritten = rewriteHtmlWithTenantSeo(html, {
      title: "Shop $$ & $& $' $` $1 <script>alert(1)</script>",
      description: 'Desc $& $\' $` $1 "quote"',
      url: 'https://tenant.example.com/?a=1&b=$&',
      ogImage: 'https://cdn.example.com/og.png',
      faviconUrl: '/assets/fav.png',
      themeAccent: '#ff0000',
    });

    expect(rewritten).toContain(
      "<title>Shop $$ &amp; $&amp; $' $` $1 &lt;script&gt;alert(1)&lt;/script&gt;</title>"
    );
    expect(rewritten).toContain(
      '<meta property="og:title" content="Shop $$ &amp; $&amp; $&#39; $` $1 &lt;script&gt;alert(1)&lt;/script&gt;" />'
    );
    expect(rewritten).toContain('content="Desc $&amp; $&#39; $` $1 &quot;quote&quot;"');
    expect(rewritten).toContain('content="https://tenant.example.com/?a=1&amp;b=$&amp;"');
    expect(rewritten).toContain('<meta name="theme-color" content="#ff0000" />');
    expect(rewritten).toContain('<link rel="icon" href="/assets/fav.png" />');
    expect(rewritten).not.toContain('<script>alert(1)</script>');
    // 确保未因 $' / $` / $& 触发 replace 模式注入而复制后文 SENTINEL_AFTER_MATCH
    expect(rewritten.match(/SENTINEL_AFTER_MATCH/g)?.length).toBe(1);
  });

  it('rejects backslash protocol-relative urls and control characters in media url', () => {
    expect(sanitizeSafeMediaUrl('/\\evil.com/x.png')).toBe('');
    expect(sanitizeSafeMediaUrl('\\\\evil.com\\x.png')).toBe('');
    expect(sanitizeSafeMediaUrl('/assets/logo.png\r\nX-Injected: 1')).toBe('');
    expect(sanitizeSafeMediaUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeSafeMediaUrl('/assets/valid-logo.png')).toBe('/assets/valid-logo.png');
    expect(sanitizeSafeMediaUrl('https://cdn.example.com/img.webp')).toBe('https://cdn.example.com/img.webp');
  });
});
