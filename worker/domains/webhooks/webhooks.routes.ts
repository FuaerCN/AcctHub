import {
  createOutboundWebhookSchema,
  externalFulfillCallbackSchema,
  positiveIntIdParamSchema,
  updateOutboundWebhookSchema,
} from '@shared/index';
import { type Context, Hono } from 'hono';
import type { AppBindings } from '../../env';
import { Errors } from '../../infra/errors';
import { EDGE_CACHE_SKIP_INVALIDATION_HEADER, getClientIp } from '../../infra/security';
import { parseJsonBody, parseRouteParams } from '../../middleware/validate.middleware';
import {
  createAdminWebhook,
  deleteAdminWebhook,
  handleExternalFulfillCallback,
  listAdminWebhooks,
  testAdminWebhook,
  updateAdminWebhook,
} from './webhooks.service';

export const webhooksAdminRoutes = new Hono<AppBindings>();
export const webhooksInboundRoutes = new Hono<AppBindings>();

function readActor(c: Context<AppBindings>) {
  const adminUser = c.get('user');
  return {
    actorUserId: adminUser?.id ?? 0,
    actorEmail: adminUser?.email ?? 'admin',
    actorRole: adminUser?.role ?? 'admin',
    ip: getClientIp(c.req.raw, c.env),
    userAgent: c.req.header('User-Agent') || '',
    requestId: c.get('requestId'),
  };
}

webhooksAdminRoutes.get('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await listAdminWebhooks(c.env));
});

webhooksAdminRoutes.post('/', async (c) => {
  const body = await parseJsonBody(c, createOutboundWebhookSchema);
  return c.json(await createAdminWebhook(c.env, body, readActor(c)), 201);
});

webhooksAdminRoutes.put('/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, updateOutboundWebhookSchema);
  return c.json(await updateAdminWebhook(c.env, id, body, readActor(c)));
});

webhooksAdminRoutes.delete('/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminWebhook(c.env, id, readActor(c)));
});

webhooksAdminRoutes.post('/:id/test', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await testAdminWebhook(c.env, id));
});

const MAX_INBOUND_CALLBACK_BYTES = 64 * 1024;

/** 外部系统自动开通完成后的 HMAC 签名凭证回填回调 */
webhooksInboundRoutes.post('/fulfill-callback', async (c) => {
  const contentLength = Number(c.req.header('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_INBOUND_CALLBACK_BYTES) {
    throw Errors.validation('Webhook 回调请求体超过最大长度限制');
  }
  const rawBody = await c.req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_INBOUND_CALLBACK_BYTES) {
    throw Errors.validation('Webhook 回调请求体超过最大长度限制');
  }
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw Errors.validation('无效的 JSON 请求体');
  }
  const parsed = externalFulfillCallbackSchema.safeParse(json);
  if (!parsed.success) {
    throw Errors.validation(parsed.error.issues[0]?.message || '请求参数无效');
  }
  const result = await handleExternalFulfillCallback(c.env, c.req.raw, rawBody, parsed.data);
  // 真实交付已在 handleExternalFulfillCallback 内按商品归属租户精准失效；重复幂等回调跳过外层误失效
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(result);
});
