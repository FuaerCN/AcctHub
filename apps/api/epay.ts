import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { uuid } from '../../packages/contracts/store.ts';
import {
  check,
  confirm,
  create,
  type Gateway,
  gateways,
  InvalidReceipt,
  list,
  request,
  UnknownPayment,
} from '../../packages/epay/index.ts';
import { allowance } from '../../packages/identity/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { paymentCollector } from '../../packages/store/tenders.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
type Db = PostgresJsDatabase;
async function attempt(action: () => Promise<object | null>) {
  try {
    const data = await action();
    return data ? Response.json(data) : Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  } catch (err) {
    if (err instanceof UnknownPayment) return Response.json({ code: 'UNKNOWN' }, { status: 503 });
    if (
      err instanceof InvalidReceipt ||
      (err instanceof Error &&
        err.cause instanceof Error &&
        'code' in err.cause &&
        err.cause.code === '23505')
    )
      return Response.json({ code: 'CONFLICT' }, { status: 409 });
    throw err;
  }
}
export function installEpayWebhook(app: App, db: Db, all: Gateway[] = gateways()) {
  app.get('/api/webhooks/epay/:merchant', async (c) => {
    const g = all.find((entry) => entry.merchant === c.req.param('merchant'));
    if (!g) return c.notFound();
    const params = new URL(c.req.url).searchParams;
    const fields = Object.fromEntries(params);
    if (Object.keys(fields).length !== params.size) return c.text('failure', 400);
    const response = await attempt(() => confirm(db, g, fields));
    return response.ok ? c.text('success') : c.text('failure', 400);
  });
  app.get('/api/webhooks/epay/:merchant/return', (c) => {
    if (!all.some((entry) => entry.merchant === c.req.param('merchant'))) return c.notFound();
    // 浏览器回跳不确认资金。仅将订单号带回商城，随后由登录用户主动查单。
    const id = uuid.safeParse(c.req.query('out_trade_no'));
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(id.success ? `/?epay=${id.data}` : '/', 303);
  });
}
export function installEpay(app: App, db: Db, all: Gateway[] = gateways()) {
  app.get('/api/epay', async (c) =>
    c.json({
      enabled: all.some((entry) => entry.tenant === c.get('actor').tenant && entry.active && !entry.platform),
      items: await list(db, c.get('actor')),
    })
  );
  app.post('/api/epay', async (c) => {
    const actor = c.get('actor');

    const data = request.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `epay:${actor.tenant}:${actor.buyer}`, 12)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    const route = await paymentCollector(db, actor, data.data.requestId, 'epay');
    const g = all.find(
      (entry) =>
        entry.tenant === actor.tenant &&
        entry.active &&
        (route?.collector
          ? entry.platform === route.collector && entry.merchant === route.merchant
          : !entry.platform)
    );
    if (!g) return c.notFound();
    return attempt(() => create(db, g, actor, data.data));
  });
  app.post('/api/epay/:id/check', async (c) => {
    const actor = c.get('actor');
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `epay-check:${actor.tenant}:${actor.buyer}`, 30)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return attempt(() => check(db, all, actor, id.data));
  });
}
