import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { allowance } from '../../packages/identity/index.ts';
import {
  check,
  confirm,
  type Gateway,
  gateways,
  history,
  PaymentConflict,
  PaymentUnknown,
  parseSession,
  start,
  verifyAccount,
} from '../../packages/payments/index.ts';
import type { Actor } from '../../packages/store/index.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
type Db = PostgresJsDatabase;
const input = z.strictObject({
  requestId: uuid,
  cents: z
    .string()
    .regex(/^[1-9]\d{2,7}$/)
    .refine((s) => Number(s) >= 500),
});
async function attempt(action: () => Promise<object | null>) {
  try {
    const data = await action();
    return data ? Response.json(data) : Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  } catch (err) {
    if (err instanceof PaymentUnknown) return Response.json({ code: 'UNKNOWN' }, { status: 503 });
    if (
      err instanceof PaymentConflict ||
      (err instanceof Error &&
        err.cause instanceof Error &&
        'code' in err.cause &&
        err.cause.code === '23505')
    )
      return Response.json({ code: 'CONFLICT' }, { status: 409 });
    throw err;
  }
}
export function installWebhook(app: App, db: Db, providers: readonly Gateway[] = gateways()) {
  app.post('/api/webhooks/stripe/:merchant', async (c) => {
    const g = providers.find((item) => item.merchant === c.req.param('merchant'));
    if (!g) return c.notFound();
    const signature = c.req.header('stripe-signature');
    if (!signature) return c.json({ code: 'INVALID' }, 400);
    let event: ReturnType<typeof g.stripe.webhooks.constructEvent>;
    try {
      event = g.stripe.webhooks.constructEvent(
        Buffer.from(await c.req.arrayBuffer()),
        signature,
        g.secret,
        300
      );
    } catch {
      return c.json({ code: 'INVALID' }, 400);
    }
    if (event.account || event.context || event.livemode !== g.live) return c.json({ code: 'INVALID' }, 400);
    if (
      ![
        'checkout.session.completed',
        'checkout.session.async_payment_succeeded',
        'checkout.session.expired',
      ].includes(event.type)
    )
      return c.json({ ok: true });
    return attempt(async () => {
      const session = parseSession(event.data.object);
      if (
        session.livemode !== g.live ||
        session.metadata.tenant !== g.tenant ||
        session.metadata.merchant !== g.merchant
      )
        throw new PaymentConflict();
      await verifyAccount(g);
      const actual = parseSession(
        await g.stripe.checkout.sessions.retrieve(session.id).catch(() => {
          throw new PaymentUnknown();
        })
      );
      if (
        actual.id !== session.id ||
        actual.amount_total !== session.amount_total ||
        actual.metadata.buyer !== session.metadata.buyer ||
        session.metadata.topup !== session.client_reference_id ||
        (session.payment_status === 'paid' && session.payment_intent !== actual.payment_intent)
      )
        throw new PaymentConflict();
      await confirm(db, g, actual, session.client_reference_id);
      return { ok: true };
    });
  });
}
export function installPayments(app: App, db: Db, providers: readonly Gateway[] = gateways()) {
  app.get('/api/topups', async (c) =>
    c.json({
      enabled: providers.some((item) => item.tenant === c.get('actor').tenant),
      items: await history(db, c.get('actor')),
    })
  );
  app.post('/api/topups', async (c) => {
    const actor = c.get('actor');
    const g = providers.find((item) => item.tenant === actor.tenant);
    if (!g) return c.notFound();
    const data = input.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `topup:${actor.tenant}:${actor.buyer}`, 12)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return attempt(() => start(db, g, actor, data.data.requestId, data.data.cents));
  });
  app.post('/api/topups/:id/check', async (c) => {
    const actor = c.get('actor');
    const g = providers.find((item) => item.tenant === actor.tenant);
    if (!g) return c.notFound();
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `topup-check:${actor.tenant}:${actor.buyer}`, 30)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return attempt(() => check(db, g, actor, id.data));
  });
}
