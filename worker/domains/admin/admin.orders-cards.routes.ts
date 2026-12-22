import {
  adminManualConfirmOrderSchema,
  adminOrdersSearchQuerySchema,
  positiveIntIdParamSchema,
} from '@shared/index';
import { type Context, Hono } from 'hono';
import type { z } from 'zod';
import type { AppBindings } from '../../env';
import { Errors } from '../../infra/errors';
import { getClientIp } from '../../infra/security';
import { parseJsonBody, parseQueryParams, parseRouteParams } from '../../middleware/validate.middleware';
import {
  approveRiskOrder,
  exportAvailableProductCardsTxt,
  getAdminOrderDetail,
  lookupAdminCardsByContent,
  manualConfirmAdminOrder,
  searchAdminOrders,
} from './admin.orders-cards.service';
import {
  adminApproveRiskSchema,
  adminCardsExportQuerySchema,
  adminCardsLookupQuerySchema,
  orderNoParamSchema,
} from './admin.schemas';

export const adminOrdersCardsRoutes = new Hono<AppBindings>();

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

async function parseOptionalJsonBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  const rawText = await c.req.text();
  let raw: unknown = {};
  if (rawText.trim()) {
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw Errors.validation('请求体必须为合法的 JSON 格式');
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw Errors.validation(first?.message || '请求参数校验失败', parsed.error.issues);
  }
  return parsed.data;
}

adminOrdersCardsRoutes.get('/orders/search', async (c) => {
  c.header('Cache-Control', 'no-store');
  const query = parseQueryParams(c, adminOrdersSearchQuerySchema);
  return c.json(await searchAdminOrders(c.env, query));
});

adminOrdersCardsRoutes.get('/orders/:orderNo/detail', async (c) => {
  c.header('Cache-Control', 'no-store');
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  return c.json(await getAdminOrderDetail(c.env, orderNo));
});

adminOrdersCardsRoutes.post('/orders/:orderNo/approve-risk', async (c) => {
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  const body = await parseOptionalJsonBody(c, adminApproveRiskSchema);
  return c.json(await approveRiskOrder(c.env, readActor(c), orderNo, new URL(c.req.url).origin, body.note));
});

adminOrdersCardsRoutes.post('/orders/:orderNo/manual-confirm', async (c) => {
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  const body = await parseJsonBody(c, adminManualConfirmOrderSchema);
  return c.json(await manualConfirmAdminOrder(c.env, readActor(c), orderNo, new URL(c.req.url).origin, body));
});

adminOrdersCardsRoutes.get('/cards/lookup', async (c) => {
  c.header('Cache-Control', 'no-store');
  const query = parseQueryParams(c, adminCardsLookupQuerySchema);
  return c.json(await lookupAdminCardsByContent(c.env, query.q));
});

adminOrdersCardsRoutes.get('/products/:id/cards/export', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const query = parseQueryParams(c, adminCardsExportQuerySchema);
  const { filename, content } = await exportAvailableProductCardsTxt(c.env, id, query.spec_id);
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});
