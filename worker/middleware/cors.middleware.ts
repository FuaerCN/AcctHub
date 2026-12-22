import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { type AppBindings, isDevOrTestEnv } from '../env';
import { canonicalizeHttpOrigin } from '../infra/cloudflare-saas';

export function createCorsMiddleware(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const allowedRaw = String(c.env.ALLOWED_ORIGINS || '').trim();
    const allowList = allowedRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        try {
          return canonicalizeHttpOrigin(entry);
        } catch {
          return entry.replace(/\/+$/, '').toLowerCase();
        }
      });

    const handler = cors({
      origin: (origin) => {
        if (!origin) return '';
        let normalizedOrigin = '';
        try {
          normalizedOrigin = canonicalizeHttpOrigin(origin);
        } catch {
          return '';
        }
        if (allowList.length > 0) {
          return allowList.includes(normalizedOrigin) ? origin : '';
        }
        if (isDevOrTestEnv(c.env)) return origin;
        const reqOrigin = canonicalizeHttpOrigin(c.req.url);
        return normalizedOrigin === reqOrigin ? origin : '';
      },
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-API-Key',
        'Idempotency-Key',
        'X-Intent-Token',
        'X-Lang',
        'X-Product-Access-Code',
        'X-Turnstile-Token',
        'cf-turnstile-response',
        'X-AcctHub-Signature',
        'X-AcctHub-Timestamp',
      ],
      exposeHeaders: [
        'X-RateLimit-Policy',
        'X-RateLimit-Limit',
        'X-RateLimit-Remaining',
        'X-RateLimit-Reset',
        'Retry-After',
      ],
      maxAge: 86400,
    });

    return handler(c, next);
  };
}
