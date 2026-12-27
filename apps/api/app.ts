import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { z } from 'zod';
import { catalog, command, uuid } from '../../packages/contracts/store.ts';
import { grantAgent } from '../../packages/identity/agents.ts';
import { type Actor, buy, Conflict, finish } from '../../packages/store/index.ts';
import { snapshot } from '../../packages/store/read.ts';
import { installAlipay, installAlipayWebhook } from './alipay.ts';
import { installAudit } from './audit.ts';
import { installBranches } from './branches.ts';
import { installBundles } from './bundles.ts';
import { installCatalog } from './catalog.ts';
import { installContent, installPublicContent } from './content.ts';
import { installEpay, installEpayWebhook } from './epay.ts';
import { installFinance } from './finance.ts';
import { installFulfillment } from './fulfillment.ts';
import { installFx } from './fx.ts';
import { installGroup } from './group.ts';
import { installHooks } from './hooks.ts';
import { installIdentity } from './identity.ts';
import { installLocales } from './locales.ts';
import { installMail } from './mail.ts';
import { installOidc } from './oidc.ts';
import { installOperations } from './operations.ts';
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
import { installSupport } from './support.ts';
import { installTiers } from './tiers.ts';
import { installUpstream } from './upstream.ts';
import { installUsdt } from './usdt.ts';
export function createApp(db: PostgresJsDatabase) {
  const app = new Hono<{ Variables: { actor: Actor } }>();
  installReseller(app, db);
  installEpayWebhook(app, db);
  installWebhook(app, db);
  installAlipayWebhook(app, db);
  installPublicSites(app, db);
  installMail(app, db);
  installOidc(app, db);
  installPublicContent(app, db);
  installFx(app);
  installIdentity(app, db);
  installAudit(app, db);
  installSeats(app, db);
  installRotation(app, db);
  installFulfillment(app, db);
  installOperations(app, db);
  installHooks(app, db);
  installContent(app, db);
  installBranches(app, db);
  installLocales(app, db);
  installReturns(app, db);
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
      return c.json({ code: err.message }, err.message === 'FULFILLMENT_LIMIT' ? 429 : 409);
    const cause = err.cause;
    if (cause instanceof Error && 'constraint_name' in cause && cause.constraint_name === 'trading_paused')
      return c.json({ code: 'PAUSED' }, 409);
    if (
      cause instanceof Error &&
      'constraint_name' in cause &&
      cause.constraint_name === 'ledger_wallet_nonnegative'
    )
      return c.json({ code: 'INSUFFICIENT' }, 409);
    // 连接中断时事务结果可能未知。让调用方保留原请求号，避免用新单重试。
    for (const failure of [cause, err]) {
      if (
        failure instanceof Error &&
        'code' in failure &&
        typeof failure.code === 'string' &&
        /^(?:08[A-Z0-9]{3}|25006|57P0[123]|ECONNRESET|EPIPE|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED)$/.test(
          failure.code
        )
      ) {
        c.header('Retry-After', '2');
        return c.json({ code: 'UNAVAILABLE' }, 503);
      }
    }
    console.error('交易处理异常', err.name);
    return c.json({ code: 'INTERNAL' }, 500);
  });
  app.get('/api/store', async (c) => {
    const { tenant, buyer } = c.get('actor');
    const data = await snapshot(db, { tenant, buyer });
    return c.json(catalog.parse(data));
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
