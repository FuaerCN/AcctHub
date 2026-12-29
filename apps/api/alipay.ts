import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { merchants } from '../../packages/alipay/gateway.ts';
import {
  check,
  create,
  InvalidReceipt,
  list,
  type Merchant,
  notify,
  UnknownPayment,
} from '../../packages/alipay/index.ts';
import { uuid } from '../../packages/contracts/store.ts';
import { allowance } from '../../packages/identity/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { paymentCollector } from '../../packages/store/tenders.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
type Db = PostgresJsDatabase;
const input = z.strictObject({ requestId: uuid, cents: z.string().regex(/^[1-9]\d{0,7}$/) });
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
export function installAlipayWebhook(app: App, db: Db, all: Merchant[] = merchants()) {
  app.post('/api/webhooks/alipay/:merchant', async (c) => {
    const g = all.find((entry) => entry.merchant === c.req.param('merchant'));
    if (!g) return c.notFound();
    if (
      c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded'
    )
      return c.text('failure', 400);
    const body = new URLSearchParams(await c.req.text());
    const fields = Object.fromEntries(body);
    if (Object.keys(fields).length !== body.size) return c.text('failure', 400);
    const response = await attempt(() => notify(db, g, fields));
    return response.ok ? c.text('success') : c.text('failure', 400);
  });
}
export function installAlipay(app: App, db: Db, all: Merchant[] = merchants()) {
  app.get('/api/alipay', async (c) =>
    c.json({
      enabled: all.some((entry) => entry.tenant === c.get('actor').tenant && entry.active && !entry.platform),
      items: await list(db, c.get('actor')),
    })
  );
  app.post('/api/alipay', async (c) => {
    const actor = c.get('actor');
    const data = input.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `alipay:${actor.tenant}:${actor.buyer}`, 12)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    const route = await paymentCollector(db, actor, data.data.requestId, 'alipay');
    const g = all.find(
      (entry) =>
        entry.tenant === actor.tenant &&
        entry.active &&
        (route?.collector
          ? entry.platform === route.collector && entry.merchant === route.merchant
          : !entry.platform)
    );
    if (!g) return c.json({ code: 'UNAVAILABLE' }, 409);
    return attempt(() => create(db, g, actor, data.data.requestId, data.data.cents));
  });
  app.post('/api/alipay/:id/check', async (c) => {
    const actor = c.get('actor');
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `alipay-check:${actor.tenant}:${actor.buyer}`, 30)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return attempt(() => check(db, all, actor, id.data));
  });
}
