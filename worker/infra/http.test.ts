import { describe, expect, it } from 'vitest';
import { assertSafeOutboundUrl, sanitizeSafeRedirectPath } from './http';

describe('outbound url ssrf protection and safe redirect path sanitization', () => {
  it('blocks trailing-dot FQDN, IPv4-translated, NAT64 and site-local IPv6 bypass vectors', () => {
    const blockedUrls = [
      'http://localhost./',
      'http://metadata.internal./',
      'http://metadata.google.internal./',
      'http://foo.local./',
      'http://foo.localhost./',
      'http://127.0.0.1./',
      'http://./',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[::ffff:0:169.254.169.254]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b:1::127.0.0.1]/',
      'http://[fec0::1]/',
      'http://[2002:7f00:1::]/',
      'http://[100::1]/',
      'http://localhost../',
      'http://api..example.com/',
    ];

    for (const url of blockedUrls) {
      expect(() => assertSafeOutboundUrl(url), url).toThrow();
    }
  });

  it('allows legitimate public IPv6, public NAT64 and public HTTPS domains', () => {
    expect(assertSafeOutboundUrl('https://[2606:4700:4700::1111]/dns-query').hostname).toBe(
      '[2606:4700:4700::1111]'
    );
    expect(assertSafeOutboundUrl('https://[2001:4860:4860::8888]/').hostname).toBe('[2001:4860:4860::8888]');
    expect(assertSafeOutboundUrl('https://[64:ff9b::1.1.1.1]/').hostname).toBe('[64:ff9b::101:101]');
    expect(assertSafeOutboundUrl('https://[0100:1::1]/').hostname).toBe('[100:1::1]');
    expect(assertSafeOutboundUrl('https://api.example.com./webhooks/callback').hostname).toBe(
      'api.example.com.'
    );
    expect(assertSafeOutboundUrl('https://api.example.com/a/../b').hostname).toBe('api.example.com');
    expect(assertSafeOutboundUrl('https://api.example.com/webhooks/callback').hostname).toBe(
      'api.example.com'
    );
  });

  it('sanitizes backslash, protocol-relative and control-char redirect paths while preserving valid paths', () => {
    const invalidInputs = [
      '/\\evil.com',
      '\\/evil.com',
      '//evil.com',
      '\\\\evil.com',
      '/orders\r\nSet-Cookie: x=1',
      '/orders\x00',
      '/orders\x7f',
      '\n/orders',
      'https://evil.com/phish',
      '',
      '   ',
    ];
    for (const input of invalidInputs) {
      expect(sanitizeSafeRedirectPath(input, '/'), input).toBe('/');
      expect(sanitizeSafeRedirectPath(input, '/agent'), input).toBe('/agent');
    }

    expect(sanitizeSafeRedirectPath(undefined, '/agent')).toBe('/agent');
    expect(sanitizeSafeRedirectPath('/orders?tab=paid&page=2#top', '/')).toBe('/orders?tab=paid&page=2#top');
    expect(sanitizeSafeRedirectPath(' /agent/products?q=abc#sec ', '/agent')).toBe(
      '/agent/products?q=abc#sec'
    );
  });
});
