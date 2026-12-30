import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Registration } from '../../packages/branches/collection.ts';
import { cartPlan, cartSelection } from '../../packages/contracts/payment-policy.ts';
import { catalog, command, coupon, uuid } from '../../packages/contracts/store.ts';
import { unavailable } from '../../packages/database/availability.ts';
import { platformDatabase, tenantDatabase, withVisit } from '../../packages/database/scope.ts';
import { grantAgent } from '../../packages/identity/agents.ts';
import { channelGateways } from '../../packages/returns/channels.ts';
import { channelCart, checkoutCart, reserveCart, walletCart } from '../../packages/store/cart.ts';
import { planCart } from '../../packages/store/cart-plan.ts';
import { cancelCheckout, currentCheckout, openCheckout, preflight } from '../../packages/store/checkout.ts';
import { type Actor, buy, Conflict, finish } from '../../packages/store/index.ts';
import { orderDetail, paymentIntent, paymentResults } from '../../packages/store/journey.ts';
import { snapshot } from '../../packages/store/read.ts';
import { preparePayment, tender } from '../../packages/store/tenders.ts';
import { installAlipay, installAlipayWebhook } from './alipay.ts';
import { installAssets } from './assets.ts';
import { installAudit } from './audit.ts';
import { installBranches } from './branches.ts';
import { installBundles } from './bundles.ts';
import { installCatalog } from './catalog.ts';
import { installContent, installPublicContent } from './content.ts';
import { installDesk } from './desk.ts';
import { installDeveloper, installOpenApi } from './developer.ts';
import { installEpay, installEpayWebhook } from './epay.ts';
import { installFinance } from './finance.ts';
import { installForms } from './forms.ts';
import { installFulfillment } from './fulfillment.ts';
import { installFx } from './fx.ts';
import { installGovernanceGate } from './governance.ts';
import { installGroup } from './group.ts';
import { createCheckoutMethods } from './guest-methods.ts';
import { installGuestPolicy, installPublicGuestPolicy } from './guest-policy.ts';
import { installPublicReceipts, installReceipts } from './guest-receipts.ts';
import { installHooks } from './hooks.ts';
import { installIdentity } from './identity.ts';
import { installListings } from './listings.ts';
import { installLocales } from './locales.ts';
import { installMail } from './mail.ts';
import { clientAddress } from './network.ts';
import { installNotifications } from './notifications.ts';
import { installOidc } from './oidc.ts';
import { installOperations } from './operations.ts';
import { installPartialRefunds } from './partial-refunds.ts';
import { installPartnerships } from './partnerships.ts';
import { installPayments, installWebhook } from './payments.ts';
import { installPricing } from './pricing.ts';
import { installPromotions } from './promotions.ts';
import { installReferrals } from './referrals.ts';
import { installKeys, installReseller } from './reseller.ts';
import { installReturns } from './returns.ts';
import { installRotation } from './rotation.ts';
import { installSeats } from './seats.ts';
import { installPublicSites, installSites } from './sites.ts';
import { installStatements } from './statements.ts';
import { installSupply } from './supply.ts';
import { installSupport } from './support.ts';
import { installTiers } from './tiers.ts';
import { installUpstream } from './upstream.ts';
import { installUsdt } from './usdt.ts';
export function createApp(
  root: PostgresJsDatabase,
  channels = channelGateways(),
  registrations?: Registration[],
  checkoutMethods = createCheckoutMethods()
) {
  const platform = platformDatabase(root);
  const db = tenantDatabase(root);
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    const visit = c.req.method === 'POST' ? c.req.header('X-Visit') : undefined;
    if (visit && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))
      return withVisit(visit, next, c.req.header('X-Visit-Source'));
    await next();
  });
  installGovernanceGate(app, platform, db);
  installReseller(app, platform);
  installEpayWebhook(app, platform);
  installWebhook(app, platform);
  installAlipayWebhook(app, platform);
  installPublicSites(app, platform);
  installMail(app, platform);
  installOidc(app, platform);
  installPublicContent(app, platform);
  installFx(app);
  installOpenApi(app, platform);
  installPublicGuestPolicy(app, platform);
  installPublicReceipts(app, platform);
  installIdentity(app, root);
  installGuestPolicy(app, db);
  installReceipts(app, db);
  installDeveloper(app, db);
  installAudit(app, db);
  installSeats(app, db);
  installDesk(app, db);
  installForms(app, db);
  installNotifications(app, db);
  installSupply(app, db);
  installAssets(app, db);
  installRotation(app, db);
  installFulfillment(app, db);
  installOperations(app, db);
  installHooks(app, db);
  installContent(app, db);
  installBranches(app, platform, db, registrations);
  installPartnerships(app, platform);
  installListings(app, platform, db, checkoutMethods);
  installLocales(app, db);
  installReturns(app, db, undefined, channels);
  installPartialRefunds(app, db, undefined, channels);
  installReferrals(app, db);
  installUsdt(app, db);
  installSites(app, db);
  installKeys(app, db);
  installEpay(app, db);
  installPayments(app, db);
  installAlipay(app, db);
  app.post('/api/agents', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const cmd = z
      .strictObject({ email: z.string().trim().toLowerCase().pipe(z.email()) })
      .safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    return (await grantAgent(db, actor, cmd.data.email))
      ? c.json({ ok: true })
      : c.json({ code: 'NOT_FOUND' }, 404);
  });
  installStatements(app, db);
  installTiers(app, db);
  installFinance(app, db);
  installSupport(app, db);
  installBundles(app, db);
  installPricing(app, db);
  installGroup(app, db);
  installUpstream(app, db);
  installCatalog(app, db);
  installPromotions(app, db);
  app.onError((err, c) => {
    if (err instanceof Conflict)
      return c.json(
        { code: err.message },
        err.message === 'FORBIDDEN'
          ? 403
          : err.message === 'FULFILLMENT_LIMIT' || err.message === 'RATE_LIMITED'
            ? 429
            : 409
      );
    const cause = err.cause;
    if (cause instanceof Error && 'constraint_name' in cause && cause.constraint_name === 'plan_limit')
      return c.json({ code: 'CONFLICT' }, 409);
    if (cause instanceof Error && 'constraint_name' in cause && cause.constraint_name === 'negative_margin')
      return c.json({ code: 'BELOW_COST' }, 409);
    if (
      cause instanceof Error &&
      'constraint_name' in cause &&
      (cause.constraint_name === 'partnership_stale' || cause.constraint_name === 'collector_changed')
    )
      return c.json({ code: 'STALE' }, 409);
    if (cause instanceof Error && 'constraint_name' in cause && cause.constraint_name === 'renewal_active')
      return c.json({ code: 'CONFLICT' }, 409);
    if (cause instanceof Error && 'constraint_name' in cause && cause.constraint_name === 'trading_paused')
      return c.json({ code: 'PAUSED' }, 409);
    if (
      cause instanceof Error &&
      'constraint_name' in cause &&
      cause.constraint_name === 'ledger_wallet_nonnegative'
    )
      return c.json({ code: 'INSUFFICIENT' }, 409);
    // 连接中断时事务结果可能未知。让调用方保留原请求号，避免用新单重试。
    if (unavailable(err)) {
      c.header('Retry-After', '2');
      return c.json({ code: 'UNAVAILABLE' }, 503);
    }
    console.error('交易处理异常', err.name);
    return c.json({ code: 'INTERNAL' }, 500);
  });
  app.get('/api/store', async (c) => {
    const { tenant, buyer } = c.get('actor');
    const data = await snapshot(db, { tenant, buyer });
    return c.json(catalog.parse(data));
  });
  app.get('/api/orders/:id', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const row = await orderDetail(db, c.get('actor'), id.data);
    return row ? c.json(row) : c.json({ code: 'UNAVAILABLE' }, 404);
  });
  app.post('/api/checkout/preflight', async (c) => {
    const input = z
      .strictObject({ sku: uuid, coupon: coupon.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await preflight(db, c.get('actor'), input.data.sku, input.data.coupon));
  });
  app.get('/api/checkout/methods', (c) => {
    const { tenant, role } = c.get('actor');
    return c.json(checkoutMethods(tenant, role));
  });
  app.get('/api/checkout/intents/:id', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    const data = await paymentIntent(db, c.get('actor'), id.data);
    return data ? c.json(data) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.get('/api/checkout/results', async (c) => {
    const page = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .safeParse(c.req.query('page') ?? 0);
    const id = uuid.optional().safeParse(c.req.query('id'));
    if (!page.success || !id.success || (page.data && id.data)) return c.json({ code: 'INVALID' }, 400);
    return c.json(await paymentResults(db, c.get('actor'), page.data, id.data));
  });
  app.get('/api/checkout', async (c) => c.json(await currentCheckout(db, c.get('actor'))));
  app.get('/api/checkout/cart-plan', async (c) => {
    const input = cartSelection.safeParse(c.req.query('skus')?.split(','));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(cartPlan.parse(await planCart(db, c.get('actor'), input.data)));
  });
  app.post('/api/checkout/cart', async (c) => {
    const input = channelCart.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await reserveCart(db, c.get('actor'), input.data, clientAddress(c.req.raw)));
  });
  app.post('/api/checkout', async (c) => {
    const input = command.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await openCheckout(db, c.get('actor'), input.data, clientAddress(c.req.raw)));
  });
  app.post('/api/checkout/:id/payments', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    const input = tender.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await preparePayment(db, c.get('actor'), id.data, input.data));
  });
  app.post('/api/checkout/:id/cancel', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await cancelCheckout(db, c.get('actor'), id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'NOT_FOUND' }, 404);
  });
  app.post('/api/orders/cart', async (c) => {
    const input = walletCart.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await checkoutCart(db, c.get('actor'), input.data));
  });
  app.post('/api/orders', async (c) => {
    const input = command.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await buy(db, c.get('actor'), input.data));
  });
  app.post('/api/orders/:id/:action', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    const action = c.req.param('action');
    if (!id.success || !['refund', 'claim'].includes(action)) return c.json({ code: 'INVALID' }, 400);
    const result = await finish(db, c.get('actor'), id.data, action === 'claim' ? 'claimed' : 'refunded');
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
  return app;
}
