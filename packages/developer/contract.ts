import { z } from 'zod';
import { formAnswers, formDefinition } from '../contracts/forms.ts';

export const base = '/api/open/v1';
export const scope = z.enum(['catalog', 'balance', 'purchase', 'order', 'delivery', 'support']);
export type Scope = z.infer<typeof scope>;
export const createInput = z.strictObject({
  label: z.string().trim().min(1).max(64),
  sandbox: z.boolean(),
  scopes: z
    .array(scope)
    .min(1)
    .max(6)
    .refine((v) => new Set(v).size === v.length),
});
const cents = z.string().regex(/^[0-9]{1,19}$/);
const id = z.uuid();
export const orderInput = z.strictObject({
  form: formAnswers.optional(),
  sku: id,
  requestId: id,
  expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
});
export const supportInput = z.strictObject({
  revision: z.int().min(0).max(2147483646),
  body: z.string().trim().min(1).max(1500),
});
const product = z.object({
  form: formDefinition.nullish(),
  sku: id,
  title: z.string(),
  kind: z.enum(['license', 'card']),
  price: cents,
  available: z.int().nonnegative(),
  warrantyDays: z.int().nonnegative(),
});
const order = z.object({
  requestId: id,
  sku: id,
  price: cents,
  payment: z.enum(['paid', 'refunded']),
  fulfillment: z.enum(['claimed', 'revoked', 'refunded', 'reserved']),
  refund: z.enum(['none', 'refunded']),
});
const support = z.object({
  revision: z.int().nonnegative(),
  state: z.enum(['none', 'message', 'close', 'replace']),
});
const events = z.object({
  events: z.array(
    z.object({
      id,
      state: z.enum(['reserved', 'claimed', 'refunded', 'revoked']),
      status: z.enum(['ready', 'leased', 'sent', 'dead']),
      attempts: z.int().nonnegative(),
      at: z.string(),
    })
  ),
});
export type Operation =
  | 'products'
  | 'stock'
  | 'wallet'
  | 'place'
  | 'order'
  | 'delivery'
  | 'support'
  | 'message'
  | 'events';
type Route = {
  method: 'get' | 'post';
  path: string;
  scope: Scope;
  title: string;
  output: z.ZodType;
  input?: z.ZodType;
};
export const routes: Record<Operation, Route> = {
  products: {
    method: 'get',
    path: '/products',
    scope: 'catalog',
    title: '商品目录',
    output: z.object({ products: z.array(product) }),
  },
  stock: {
    method: 'get',
    path: '/products/:sku',
    scope: 'catalog',
    title: '当前规格及库存',
    output: product,
  },
  wallet: {
    method: 'get',
    path: '/balance',
    scope: 'balance',
    title: '钱包可用余额',
    output: z.object({ currency: z.literal('CNY'), cents }),
  },
  place: {
    method: 'post',
    path: '/orders',
    scope: 'purchase',
    title: '使用钱包下单并领取',
    input: orderInput,
    output: order,
  },
  order: {
    method: 'get',
    path: '/orders/:requestId',
    scope: 'order',
    title: '查询订单、付款、履约及退款状态',
    output: order,
  },
  events: {
    method: 'get',
    path: '/orders/:requestId/events',
    scope: 'order',
    title: '读取订单事件与回调投递状态',
    output: events,
  },
  delivery: {
    method: 'get',
    path: '/orders/:requestId/delivery',
    scope: 'delivery',
    title: '读取已交付内容',
    output: z.object({ delivery: z.string().nullable() }),
  },
  support: {
    method: 'get',
    path: '/orders/:requestId/support',
    scope: 'support',
    title: '读取售后版本与状态',
    output: support,
  },
  message: {
    method: 'post',
    path: '/orders/:requestId/support',
    scope: 'support',
    title: '按最新版本提交售后申请或补充说明',
    input: supportInput,
    output: support,
  },
};
export const operations = Object.keys(routes) as Operation[];
const content = (schema: z.ZodType) => ({ 'application/json': { schema: z.toJSONSchema(schema) } });
export function openApi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const name of operations) {
    const { method, path, scope, title, output, input } = routes[name];
    const normalized = path.replace(/:(\w+)/g, '{$1}');
    paths[normalized] ??= {};
    const methods = paths[normalized];
    methods[method] = {
      operationId: name,
      summary: title,
      'x-scope': scope,
      parameters: [...path.matchAll(/:(\w+)/g)].map(([, key]) => ({
        name: key,
        in: 'path',
        required: true,
        schema: z.toJSONSchema(id),
      })),
      ...(input ? { requestBody: { required: true, content: content(input) } } : {}),
      responses: {
        200: { description: '成功', content: content(output) },
        default: { description: '请求失败', content: content(z.object({ code: z.string() })) },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'AcctHub 应用接口', version: '1.0.0' },
    servers: [{ url: base }],
    paths,
    security: [{ application: [] }],
    components: { securitySchemes: { application: { type: 'http', scheme: 'bearer' } } },
  };
}
