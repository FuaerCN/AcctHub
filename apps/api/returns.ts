import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { acceptWalletRefund, refundQueue } from '../../packages/finance/refund-routing.ts';
import { gateways, PaymentConflict, PaymentUnknown } from '../../packages/payments/index.ts';
import { channelGateways, channelList, channelReturn } from '../../packages/returns/channels.ts';
import { check, list, ReturnConflict, start } from '../../packages/returns/index.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installReturns(
  app: Hono<{ Variables: { actor: Actor } }>,
  db: PostgresJsDatabase,
  providers = gateways(),
  channels = channelGateways()
) {
  app.get('/api/refunds', async (c) => {
    const target = z.uuid().optional().safeParse(c.req.query('checkout'));
    if (!target.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await refundQueue(db, c.get('actor'), target.data));
  });
  app.post('/api/refunds/:id/wallet', async (c) => {
    const id = uuid.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return (await acceptWalletRefund(db, c.get('actor'), id.data))
      ? c.json({ ok: true })
      : c.json({ code: 'CONFLICT' }, 409);
  });
  app.get('/api/returns', async (c) => {
    const actor = c.get('actor');
    const choice = z.enum(['stripe', 'alipay', 'epay']).safeParse(c.req.query('provider') ?? 'stripe');
    if (!choice.success) return c.json({ code: 'INVALID' }, 400);
    const selected = channels.filter((item) => item.tenant === actor.tenant && item.provider === choice.data);
    const g = choice.data === 'stripe' ? providers.find((item) => item.tenant === actor.tenant) : undefined;
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.optional().safeParse(c.req.query('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    if (choice.data !== 'stripe')
      return c.json({
        enabled: selected.length > 0,
        items: await channelList(db, selected, id.data ?? null),
      });
    return c.json({ enabled: !!g, items: g ? await list(db, g, actor.tenant, id.data ?? null) : [] });
  });
  app.post('/api/returns/:id/:action', async (c) => {
    const actor = c.get('actor');
    const choice = z.enum(['stripe', 'alipay', 'epay']).safeParse(c.req.query('provider') ?? 'stripe');
    if (!choice.success) return c.json({ code: 'INVALID' }, 400);
    const selected = channels.filter((item) => item.tenant === actor.tenant && item.provider === choice.data);
    const g = choice.data === 'stripe' ? providers.find((item) => item.tenant === actor.tenant) : undefined;
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    if (!g && !selected.length) return c.notFound();
    const id = uuid.safeParse(c.req.param('id'));
    const action = c.req.param('action');
    if (!id.success || !['start', 'check'].includes(action)) return c.json({ code: 'INVALID' }, 400);
    try {
      if (action === 'check')
        return c.json({
          state: g
            ? await check(db, g, actor.tenant, id.data)
            : await channelReturn(db, selected, actor, id.data),
        });
      const input = z
        .strictObject({ reason: z.string().trim().min(1).max(240) })
        .safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ code: 'INVALID' }, 400);
      return c.json({
        state: g
          ? await start(db, g, actor, id.data, input.data.reason)
          : await channelReturn(db, selected, actor, id.data, input.data.reason),
      });
    } catch (err) {
      if (err instanceof PaymentUnknown) return c.json({ code: 'UNKNOWN' }, 503);
      if (err instanceof ReturnConflict || err instanceof PaymentConflict)
        return c.json({ code: 'CONFLICT' }, 409);
      if (
        err instanceof Error &&
        err.cause instanceof Error &&
        'constraint_name' in err.cause &&
        err.cause.constraint_name === 'ledger_wallet_nonnegative'
      )
        return c.json({ code: 'INSUFFICIENT' }, 409);
      throw err;
    }
  });
}
