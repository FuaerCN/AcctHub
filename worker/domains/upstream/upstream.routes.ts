import { resolveRequestLocale, translateApiErrorMessage } from '@shared/constants/error-codes';
import { updateUpstreamSourceSchema, upsertUpstreamSourceSchema } from '@shared/index';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppBindings } from '../../env';
import { AppError, Errors } from '../../infra/errors';
import { EDGE_CACHE_SKIP_INVALIDATION_HEADER, getClientIp } from '../../infra/security';

import {
  createUpstreamSource,
  deleteUpstreamBinding,
  deleteUpstreamSource,
  getUpstreamAdminOverview,
  listUpstreamBindings,
  listUpstreamSourceItems,
  mutateUpstreamItem,
  refreshUpstreamSourceBalance,
  testUpstreamSource,
  updateUpstreamBinding,
  updateUpstreamSource,
  upsertUpstreamBinding,
} from './upstream.admin.service';
import { pollSingleUpstreamOrder } from './upstream.fulfillment.service';
import {
  getUpstreamOrdersLedger,
  manualFulfillLocalOrder,
  processUpstreamWebhook,
  retryLocalOrderProcurement,
} from './upstream.ops.service';
import {
  procureAfterSaleReplacementForTicket,
  pullUpstreamCardsToLocalStock,
  refundFailedOrderToUserBalance,
} from './upstream.recovery.service';
import { sendReplacementMail } from './upstream.replacement.service';
import { syncUpstreamSource } from './upstream.sync.service';

export const upstreamAdminRoutes = new Hono<AppBindings>();
export const upstreamWebhookRoutes = new Hono<AppBindings>();

const MAX_UPSTREAM_WEBHOOK_BYTES = 128 * 1024;

function readAdminActor(c: Context<AppBindings>) {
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

/** 解析上游异步回调请求体：严格限制大小并校验 JSON Plain Object，原生兼容 x-www-form-urlencoded 表单回调 */
async function parseUpstreamWebhookPayload(req: Request): Promise<Record<string, unknown>> {
  const contentLength = Number(req.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_UPSTREAM_WEBHOOK_BYTES) {
    throw Errors.validation('回调请求体超过最大长度限制');
  }
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  const rawText = await req.text();
  if (new TextEncoder().encode(rawText).byteLength > MAX_UPSTREAM_WEBHOOK_BYTES) {
    throw Errors.validation('回调请求体超过最大长度限制');
  }
  if (!rawText.trim()) {
    throw Errors.validation('回调请求体不能为空');
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawText);
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of params.entries()) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw Errors.validation('回调表单包含非法保留字段名');
      }
      if (Object.hasOwn(out, k) && out[k] !== v) {
        throw Errors.validation('回调表单包含重复且冲突的参数字段');
      }
      out[k] = v;
    }
    return out;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw Errors.validation('回调请求体必须为合法 JSON 对象或表单格式');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Errors.validation('回调 JSON 请求体必须为键值对象');
  }
  return parsed as Record<string, unknown>;
}

// 公开带签名上游异步发货回调：POST /api/webhooks/upstream/:sourceId
upstreamWebhookRoutes.post('/:sourceId', async (c) => {
  const sourceId = parsePositiveId(c.req.param('sourceId'), '上游源 ID');
  const body = await parseUpstreamWebhookPayload(c.req.raw);
  const res = await processUpstreamWebhook(
    c.env,
    sourceId,
    body,
    c.req.raw.headers,
    new URL(c.req.url).origin
  );
  // 真实交付与预拉入库已在服务层精准递增 catalog 世代号，路由层跳过全局缓存重复/重放失效
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(res.body, res.status as ContentfulStatusCode);
});

upstreamAdminRoutes.get('/', async (c) => c.json(await getUpstreamAdminOverview(c.env)));

upstreamAdminRoutes.post('/', async (c) => {
  const parsed = upsertUpstreamSourceSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw Errors.validation('货源配置无效');
  return c.json(await createUpstreamSource(c.env, parsed.data, c.req.header('Idempotency-Key')));
});

function parsePositiveId(raw: string | undefined, label = '编号'): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw Errors.validation(`请提供有效的${label}`);
  return id;
}

upstreamAdminRoutes.put('/:id', async (c) => {
  const id = parsePositiveId(c.req.param('id'), '货源编号');
  const parsed = updateUpstreamSourceSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw Errors.validation('货源配置无效');
  return c.json(await updateUpstreamSource(c.env, id, parsed.data));
});

upstreamAdminRoutes.delete('/:id', async (c) =>
  c.json(await deleteUpstreamSource(c.env, parsePositiveId(c.req.param('id'), '货源编号')))
);

upstreamAdminRoutes.post('/:id/test', async (c) =>
  c.json(await testUpstreamSource(c.env, parsePositiveId(c.req.param('id'), '货源编号')))
);

upstreamAdminRoutes.post('/:id/balance', async (c) =>
  c.json(await refreshUpstreamSourceBalance(c.env, parsePositiveId(c.req.param('id'), '货源编号')))
);

upstreamAdminRoutes.post('/:id/sync', async (c) => {
  const result = await syncUpstreamSource(c.env, parsePositiveId(c.req.param('id'), '货源编号'), 'manual');
  if (result.synced_count === 0 && result.out_of_stock_count === 0) {
    c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  }
  return c.json(result);
});

upstreamAdminRoutes.get('/:id/items', async (c) =>
  c.json(await listUpstreamSourceItems(c.env, parsePositiveId(c.req.param('id'), '货源编号')))
);

upstreamAdminRoutes.put('/items/:itemId', async (c) => {
  const itemId = parsePositiveId(c.req.param('itemId'), '上游商品编号');
  const body = (await c.req.json().catch(() => ({}))) as Parameters<typeof mutateUpstreamItem>[2];
  const result = await mutateUpstreamItem(c.env, itemId, body);
  if (!body.action || body.action === 'reset_pending') {
    c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  }
  return c.json(result);
});

// SKU 级多上游路由绑定 CRUD 与预拉囤货
function parseProductScope(raw: string | undefined) {
  return parsePositiveId(raw, '商品编号');
}

upstreamAdminRoutes.get('/bindings/list', async (c) => {
  const rawPid = c.req.query('product_id');
  return c.json(
    await listUpstreamBindings(c.env, rawPid === undefined ? undefined : parseProductScope(rawPid))
  );
});

upstreamAdminRoutes.post('/bindings', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json(await upsertUpstreamBinding(c.env, body));
});

upstreamAdminRoutes.put('/bindings/:bindingId', async (c) => {
  const bindingId = parsePositiveId(c.req.param('bindingId'), '绑定编号');
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json(
    await updateUpstreamBinding(c.env, bindingId, parseProductScope(c.req.query('product_id')), body)
  );
});

upstreamAdminRoutes.delete('/bindings/:bindingId', async (c) =>
  c.json(
    await deleteUpstreamBinding(
      c.env,
      parsePositiveId(c.req.param('bindingId'), '绑定编号'),
      parseProductScope(c.req.query('product_id'))
    )
  )
);

upstreamAdminRoutes.post('/bindings/:bindingId/pull-cards', async (c) => {
  const bindingId = parsePositiveId(c.req.param('bindingId'), '绑定编号');
  const body = (await c.req.json().catch(() => ({}))) as { quantity?: number };
  try {
    const res = await pullUpstreamCardsToLocalStock(c.env, {
      bindingId,
      quantity: Number(body.quantity || 5),
      originUrl: new URL(c.req.url).origin,
    });
    return c.json({ ok: true, ...res });
  } catch (err) {
    const raw = err instanceof Error ? err.message : '预拉卡密失败';
    return c.json(
      { error: translateApiErrorMessage(raw, 'BAD_REQUEST', resolveRequestLocale(c.req.raw.headers), 400) },
      400
    );
  }
});

// 采购台账、主动查单、异常单换源重试、人工补发、异常退款与售后换新
upstreamAdminRoutes.get('/orders/ledger', async (c) => c.json(await getUpstreamOrdersLedger(c.env)));

upstreamAdminRoutes.post('/orders/:upOrderId/poll', async (c) => {
  const upOrderId = parsePositiveId(c.req.param('upOrderId'), '采购单编号');
  try {
    const res = await pollSingleUpstreamOrder(c.env, upOrderId, new URL(c.req.url).origin);
    if (res.status === 'pending' || res.status === 'timeout_unknown' || res.status === 'orphan') {
      c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
    }
    return c.json({ ok: true, ...res });
  } catch (err) {
    const raw = err instanceof Error ? err.message : '主动查单失败';
    return c.json(
      { error: translateApiErrorMessage(raw, 'BAD_REQUEST', resolveRequestLocale(c.req.raw.headers), 400) },
      400
    );
  }
});

upstreamAdminRoutes.post('/local-orders/:orderNo/retry', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { source_id?: number };
  return c.json(
    await retryLocalOrderProcurement(
      c.env,
      c.req.param('orderNo'),
      body.source_id ? Number(body.source_id) : undefined,
      new URL(c.req.url).origin
    )
  );
});

upstreamAdminRoutes.post('/local-orders/:orderNo/manual-fulfill', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    cards_text?: string;
    upstream_order_no?: string;
    upstream_cost?: number;
  };
  return c.json(
    await manualFulfillLocalOrder(
      c.env,
      c.req.param('orderNo'),
      body,
      new URL(c.req.url).origin,
      readAdminActor(c)
    )
  );
});

upstreamAdminRoutes.post('/local-orders/:orderNo/refund-balance', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { walletCompensation?: boolean } | null;
  try {
    const res = await refundFailedOrderToUserBalance(
      c.env,
      c.req.param('orderNo'),
      body?.walletCompensation === true
    );
    return c.json({ ok: true, ...res });
  } catch (err) {
    if (err instanceof AppError) {
      return c.json(
        {
          error: translateApiErrorMessage(
            err.message,
            err.code,
            resolveRequestLocale(c.req.raw.headers),
            400
          ),
        },
        400
      );
    }
    throw err;
  }
});

upstreamAdminRoutes.post('/tickets/:ticketId/replace-via-upstream', async (c) => {
  const ticketId = parsePositiveId(c.req.param('ticketId'), '工单编号');
  const body = (await c.req.json().catch(() => ({}))) as {
    quantity?: number;
    source_id?: number;
    note?: string;
  };
  try {
    const res = await procureAfterSaleReplacementForTicket(c.env, {
      ticketId,
      quantity: body.quantity !== undefined && body.quantity !== null ? Number(body.quantity) : 1,
      specificSourceId:
        body.source_id !== undefined && body.source_id !== null ? Number(body.source_id) : undefined,
      note: body.note,
      originUrl: new URL(c.req.url).origin,
      actor: readAdminActor(c),
    });
    return c.json(res);
  } catch (err) {
    if (err instanceof AppError) throw err;
    const raw = err instanceof Error ? err.message : '上游补采换新失败';
    return c.json(
      { error: translateApiErrorMessage(raw, 'BAD_REQUEST', resolveRequestLocale(c.req.raw.headers), 400) },
      400
    );
  }
});

upstreamAdminRoutes.post('/tickets/:ticketId/retry-replacement-email', async (c) => {
  const res = await sendReplacementMail(
    c.env,
    parsePositiveId(c.req.param('ticketId'), '工单编号'),
    new URL(c.req.url).origin,
    true
  );
  return c.json(res);
});
