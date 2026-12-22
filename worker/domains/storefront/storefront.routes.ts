import { resolveRequestLocale } from '@shared/constants/error-codes';
import {
  conciergeMatchInputSchema,
  restockSubscribeInputSchema,
  storefrontCheckoutPreviewSchema,
  storefrontProductParamSchema,
  storefrontProductsQuerySchema,
  validateCouponInputSchema,
} from '@shared/index';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../../env';
import { Errors } from '../../infra/errors';
import { withEdgeCache } from '../../infra/security';
import { parseJsonBody, parseQueryParams, parseRouteParams } from '../../middleware/validate.middleware';
import {
  getStorefrontBootstrap,
  getStorefrontProductDetail,
  listHelpArticles,
  listStorefrontProducts,
  matchConciergeProducts,
  previewStorefrontCheckout,
  subscribeRestockAlert,
  validateCheckoutCoupon,
} from './storefront.service';

export const storefrontRoutes = new Hono<AppBindings>();

function resolveTenantCacheScope(tenant: { isSubAgent: boolean; agentId: number | null }): string {
  return tenant.isSubAgent && tenant.agentId ? `t_${tenant.agentId}` : 't_0';
}

storefrontRoutes.get('/bootstrap', async (c) => {
  const tenant = c.get('tenant');
  if (tenant.isSuspended) {
    throw Errors.forbidden('当前代理分站已暂停营业');
  }
  return withEdgeCache(c, 15, () => getStorefrontBootstrap(c.env, tenant), {
    namespace: 'bootstrap',
    allowedQueryParams: [],
    tenantScope: resolveTenantCacheScope(tenant),
  });
});

storefrontRoutes.get('/products', async (c) => {
  const tenant = c.get('tenant');
  if (tenant.isSuspended) {
    throw Errors.forbidden('当前代理分站已暂停营业');
  }
  const query = parseQueryParams(c, storefrontProductsQuerySchema);
  return withEdgeCache(c, 10, () => listStorefrontProducts(c.env, tenant, query), {
    namespace: 'catalog',
    allowedQueryParams: ['category', 'q', 'tag'],
    tenantScope: resolveTenantCacheScope(tenant),
    normalizeQueryParam: (key, value) => {
      if (key === 'category') {
        const lower = value.trim().toLowerCase();
        return lower === 'featured' ? '' : lower;
      }
      if (key === 'q') return value.trim().replace(/\s+/g, ' ').toLowerCase();
      return value.trim();
    },
  });
});

const productDetailQuerySchema = z.object({
  access_code: z.string().trim().max(64, '访问口令长度不能超过 64 个字符').optional(),
});

storefrontRoutes.get('/products/:idOrSlug', async (c) => {
  const tenant = c.get('tenant');
  if (tenant.isSuspended) {
    throw Errors.forbidden('当前代理分站已暂停营业');
  }
  const { idOrSlug } = parseRouteParams(c, storefrontProductParamSchema);
  const query = parseQueryParams(c, productDetailQuerySchema);
  const headerCode = (c.req.header('X-Product-Access-Code') || '').trim();
  if (headerCode.length > 64) {
    throw Errors.validation('访问口令长度不能超过 64 个字符');
  }
  const accessCode = query.access_code || headerCode;
  if (!accessCode) {
    const trimmedIdOrSlug = idOrSlug.trim();
    const canonicalIdOrSlug = /^\d+$/.test(trimmedIdOrSlug)
      ? String(Number(trimmedIdOrSlug))
      : trimmedIdOrSlug.toLowerCase();
    return withEdgeCache(c, 10, () => getStorefrontProductDetail(c.env, tenant, canonicalIdOrSlug, ''), {
      namespace: 'catalog',
      allowedQueryParams: [],
      tenantScope: resolveTenantCacheScope(tenant),
      canonicalPath: `/api/storefront/products/${encodeURIComponent(canonicalIdOrSlug)}`,
    });
  }
  const result = await getStorefrontProductDetail(c.env, tenant, idOrSlug, accessCode);
  return c.json(result, 200, {
    'Cache-Control': 'private, no-store',
    Vary: 'Host, X-Product-Access-Code',
  });
});

storefrontRoutes.post('/concierge/match', async (c) => {
  const input = await parseJsonBody(c, conciergeMatchInputSchema);
  const locale = resolveRequestLocale(c.req.raw.headers);
  const result = await matchConciergeProducts(c.env, c.get('tenant'), input.prompt, locale);
  return c.json(result);
});

storefrontRoutes.get('/help', async (c) => {
  const tenant = c.get('tenant');
  if (tenant.isSuspended) {
    throw Errors.forbidden('当前代理分站已暂停营业');
  }
  return withEdgeCache(c, 30, () => listHelpArticles(c.env, tenant), {
    namespace: 'help',
    allowedQueryParams: [],
    tenantScope: resolveTenantCacheScope(tenant),
  });
});

storefrontRoutes.post('/coupons/validate', async (c) => {
  const input = await parseJsonBody(c, validateCouponInputSchema);
  const result = await validateCheckoutCoupon(c.env, c.req.raw, c.get('tenant'), input);
  return c.json(result);
});

storefrontRoutes.post('/checkout/preview', async (c) => {
  const input = await parseJsonBody(c, storefrontCheckoutPreviewSchema);
  const result = await previewStorefrontCheckout(c.env, c.req.raw, c.get('tenant'), input);
  return c.json(result);
});

storefrontRoutes.post('/restock-subscribe', async (c) => {
  const input = await parseJsonBody(c, restockSubscribeInputSchema);
  const locale = resolveRequestLocale(c.req.raw.headers);
  const result = await subscribeRestockAlert(c.env, c.get('tenant'), input, locale);
  return c.json(result);
});
