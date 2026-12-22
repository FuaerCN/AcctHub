import type { MiddlewareHandler } from 'hono';
import { type AppBindings, isDevOrTestEnv } from '../env';

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://challenges.cloudflare.com",
  'frame-src https://challenges.cloudflare.com',
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

/** 为 API JSON、SSR HTML 与错误页统一注入纵深防御 HTTP 安全响应头 */
export function applySecurityHeadersToResponse(res: Response, isProdLike: boolean): Response {
  const headers = new Headers(res.headers);
  if (!headers.has('X-Content-Type-Options')) {
    headers.set('X-Content-Type-Options', 'nosniff');
  }
  if (!headers.has('X-Frame-Options')) {
    headers.set('X-Frame-Options', 'DENY');
  }
  if (!headers.has('Referrer-Policy')) {
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  if (!headers.has('Permissions-Policy')) {
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
  }
  if (!headers.has('X-Permitted-Cross-Domain-Policies')) {
    headers.set('X-Permitted-Cross-Domain-Policies', 'none');
  }
  if (!headers.has('Content-Security-Policy')) {
    const ct = (headers.get('Content-Type') || '').toLowerCase();
    headers.set('Content-Security-Policy', ct.includes('text/html') ? HTML_CSP : API_CSP);
  }
  if (isProdLike && !headers.has('Strict-Transport-Security')) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function createSecurityHeadersMiddleware(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    await next();
    if (c.res) {
      c.res = applySecurityHeadersToResponse(c.res, !isDevOrTestEnv(c.env));
    }
  };
}
