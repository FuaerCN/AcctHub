import { resolveRequestLocale, translateApiErrorMessage } from '@shared/constants/error-codes';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import type { AppBindings } from '../../env';
import { EDGE_CACHE_SKIP_INVALIDATION_HEADER } from '../../infra/security';
import {
  authenticateResellerKey,
  buildResellerBalancePayload,
  createResellerOrder,
  getResellerCompatCatalog,
  getResellerOrderStatus,
  listResellerProducts,
} from './reseller.service';

const resellerOrderPayloadSchema = z
  .object({
    product_id: z.union([z.number(), z.string()]).optional(),
    spec_id: z.string().max(64).optional(),
    quantity: z.union([z.number(), z.string()]).optional(),
    customer_ref: z.unknown().optional(),
    idempotency_key: z.string().max(128).optional(),
    out_trade_no: z.string().max(128).optional(),
  })
  .passthrough();

// B2B 批发开放接口（/api/v1/reseller/*）：仅支持 Bearer / X-API-Key 请求头、IP 白名单与兼容目录
export const resellerApiRoutes = new Hono<AppBindings>();

resellerApiRoutes.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});

function localizeResellerAuthError(headers: Headers, rawError: string, status = 403): string {
  const code = status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN';
  return translateApiErrorMessage(rawError, code, resolveRequestLocale(headers), status);
}

resellerApiRoutes.get('/balance', async (c) => {
  const authRes = await authenticateResellerKey(c.req.raw, c.env);
  if ('error' in authRes) {
    return c.json({ error: localizeResellerAuthError(c.req.raw.headers, authRes.error) }, authRes.status);
  }
  return c.json(buildResellerBalancePayload(authRes.agent));
});

resellerApiRoutes.get('/products', async (c) => {
  const authRes = await authenticateResellerKey(c.req.raw, c.env);
  if ('error' in authRes) {
    return c.json({ error: localizeResellerAuthError(c.req.raw.headers, authRes.error) }, authRes.status);
  }
  const data = await listResellerProducts(c.env, authRes.agent);
  return c.json(data);
});

const MAX_RESELLER_ORDER_BODY_BYTES = 32 * 1024;

resellerApiRoutes.post('/order', async (c) => {
  const contentLen = Number(c.req.header('content-length') || '0');
  if (Number.isFinite(contentLen) && contentLen > MAX_RESELLER_ORDER_BODY_BYTES) {
    return c.json({ error: 'Request body exceeds 32KB limit' }, 413);
  }
  const rawBody = await c.req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_RESELLER_ORDER_BODY_BYTES) {
    return c.json({ error: 'Request body exceeds 32KB limit' }, 413);
  }

  const authRes = await authenticateResellerKey(c.req.raw, c.env, rawBody);
  if ('error' in authRes) {
    return c.json({ error: localizeResellerAuthError(c.req.raw.headers, authRes.error) }, authRes.status);
  }

  let rawJson: unknown = null;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    rawJson = null;
  }
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }
  const parsed = resellerOrderPayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid request payload' }, 400);
  }

  const res = await createResellerOrder(
    c.env,
    authRes.agent,
    parsed.data,
    c.req.header('Idempotency-Key'),
    new URL(c.req.url).origin
  );
  // 下单成功已在 createResellerOrder 内部精准递增 catalog 世代号；幂等重放与无变更分支跳过外层重复/误失效
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(res.body, res.status as ContentfulStatusCode);
});

resellerApiRoutes.get('/order', async (c) => {
  const authRes = await authenticateResellerKey(c.req.raw, c.env);
  if ('error' in authRes) {
    return c.json({ error: localizeResellerAuthError(c.req.raw.headers, authRes.error) }, authRes.status);
  }
  const result = await getResellerOrderStatus(c.env, authRes.agent, {
    orderNo: c.req.query('order_no'),
    idempotencyKey: c.req.query('idempotency_key'),
  });
  return c.json(result.body, result.status as ContentfulStatusCode);
});

// 兼容 AcgFaka（异次元）/ Dujiaoka（独角数卡）下游批采对接协议
resellerApiRoutes.get('/compat/catalog', async (c) => {
  const authRes = await authenticateResellerKey(c.req.raw, c.env);
  if ('error' in authRes) {
    return c.json(
      { code: authRes.status, msg: localizeResellerAuthError(c.req.raw.headers, authRes.error) },
      authRes.status
    );
  }
  return c.json(await getResellerCompatCatalog(c.env, authRes.agent));
});
