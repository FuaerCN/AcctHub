import { createOrderInputSchema } from '@shared/contracts/order.contract';
import { expect, it } from 'vitest';
import { docsZhCN } from '../../i18n/namespaces/docs/zh-CN';
import { buildEndpoints } from './api-docs.catalog';

it('[B48] 批采文档区分已交付与已扣款待交付，并用原业务号查单', () => {
  const endpoints = buildEndpoints(docsZhCN);
  const purchase = endpoints.find(({ id }) => id === 'reseller-order');
  const lookup = endpoints.find(({ id }) => id === 'reseller-order-status');
  expect(purchase?.method).toBe('POST');
  expect(lookup).toMatchObject({ method: 'GET', path: purchase?.path, auth: 'reseller_key' });
  expect(purchase?.summary).toContain('upstream_pending 已扣款，cards 为空');
  expect(purchase?.sampleResponse).toMatchObject({ status: 'delivered', cards: [expect.any(String)] });
  expect(lookup?.sampleResponse).toMatchObject({
    order_no: purchase?.sampleResponse.order_no,
    status: 'upstream_pending',
    cards: [],
    total_deducted: purchase?.sampleResponse.total_deducted,
  });
  expect(lookup?.params?.map(({ name }) => name)).toEqual(['Authorization', 'order_no', 'idempotency_key']);
});

it('[B50] 查单文档说明每页最多五十条并给出读取下一页的游标', () => {
  const lookup = buildEndpoints(docsZhCN).find(({ path }) => path === '/api/orders/lookup');
  expect(lookup?.summary).toMatch(/本站本人的订单.*每页最多 50 条/);
  expect(lookup?.params).toContainEqual(
    expect.objectContaining({ name: 'cursor', desc: expect.stringContaining('next_cursor') })
  );
  expect(lookup?.sampleResponse).toHaveProperty('next_cursor');
});

it('API 文档与真实后端契约保持严格对齐（B2B 余额、下单字段、纯 Host 路由、分站品牌锁定）', () => {
  const endpoints = buildEndpoints(docsZhCN);

  const resellerBalance = endpoints.find(({ id }) => id === 'reseller-balance');
  expect(resellerBalance?.sampleResponse).toHaveProperty('tier_name');
  expect(resellerBalance?.sampleResponse).toHaveProperty('tier_discount_rate');
  expect(resellerBalance?.sampleResponse).toHaveProperty('total_recharged');
  expect(resellerBalance?.sampleResponse).not.toHaveProperty('commission_rate');

  const resellerOrder = endpoints.find(({ id }) => id === 'reseller-order');
  const resellerOrderParams = resellerOrder?.params?.map((p) => `${p.in}:${p.name}`) ?? [];
  expect(resellerOrderParams).toContain('header:Idempotency-Key');
  expect(resellerOrderParams).toContain('body:out_trade_no');

  const bootstrap = endpoints.find(({ id }) => id === 'storefront-bootstrap');
  expect(bootstrap?.params?.map((p) => p.name)).toEqual(['Host']);

  const productDetail = endpoints.find(({ id }) => id === 'storefront-product-detail');
  const detailParams = productDetail?.params?.map((p) => `${p.in}:${p.name}`) ?? [];
  expect(detailParams).toContain('query:access_code');
  expect(detailParams).toContain('header:X-Product-Access-Code');

  const ordersCreate = endpoints.find(({ id }) => id === 'orders-create');
  const documentedOrderFields = new Set(ordersCreate?.params?.map((p) => p.name) ?? []);
  for (const key of Object.keys(createOrderInputSchema.shape)) {
    if (key === 'cf-turnstile-response') continue;
    expect(documentedOrderFields.has(key), `orders-create 缺少字段: ${key}`).toBe(true);
  }

  const authLogin = endpoints.find(({ id }) => id === 'auth-login');
  const authParams = authLogin?.params?.map((p) => p.name) ?? [];
  expect(authParams).toContain('totp_code');
  expect(authParams).toContain('turnstile_token');

  const agentApply = endpoints.find(({ id }) => id === 'agent-apply');
  const slugParam = agentApply?.params?.find((p) => p.name === 'slug');
  const brandParam = agentApply?.params?.find((p) => p.name === 'brand_name');
  expect(slugParam?.required).toBe(false);
  expect(brandParam?.required).toBe(false);
  expect(agentApply?.sampleRequestBody).not.toHaveProperty('slug');
});
