import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { uuid } from '../../packages/contracts/store.ts';
import { FinanceConflict, relate, requestWithdrawal, review } from '../../packages/finance/index.ts';
import { memberHistory, operate, operation, setRate } from '../../packages/finance/members.ts';
import { sendPayout } from '../../packages/finance/payout.ts';
import { finance, walletPage } from '../../packages/finance/read.ts';
import { period, reports } from '../../packages/finance/reports.ts';
import { reversals, reverse } from '../../packages/finance/reversals.ts';
import { MAX_CENTS } from '../../packages/money/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { accountOverview } from '../../packages/store/overview.ts';

const email = z.string().trim().toLowerCase().pipe(z.email());
const relation = z.strictObject({ email, parent: email.nullable(), bps: z.number().int().min(0).max(10000) });
const withdrawal = z.strictObject({
  requestId: uuid,
  cents: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .transform((s) => BigInt(s))
    .pipe(z.bigint().max(MAX_CENTS)),
});
const payment = z.strictObject({ reference: z.string().trim().min(1).max(120) });

async function change(run: () => Promise<boolean> | Promise<void>) {
  try {
    return (await run()) === false
      ? Response.json({ code: 'NOT_FOUND' }, { status: 404 })
      : Response.json({ ok: true });
  } catch (err) {
    if (
      err instanceof FinanceConflict ||
      (err instanceof Error &&
        err.cause instanceof Error &&
        'constraint_name' in err.cause &&
        err.cause.constraint_name === 'withdrawals_tenant_reference_key')
    ) {
      return Response.json({ code: 'CONFLICT' }, { status: 409 });
    }
    throw err;
  }
}

export function installFinance(app: Hono<{ Variables: { actor: Actor } }>, db: PostgresJsDatabase) {
  app.post('/api/finance/rates', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const body = z
      .strictObject({ email, bps: z.int().min(0).max(10000), version: z.int().nonnegative() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ code: 'INVALID' }, 400);
    return change(() => setRate(db, actor, body.data));
  });
  app.post('/api/finance/members', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = operation.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return change(() => operate(db, actor, input.data));
  });
  app.get('/api/finance/members', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = email.safeParse(c.req.query('email'));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await memberHistory(db, actor.tenant, input.data));
  });
  app.get('/api/finance/overview', async (c) => c.json(await accountOverview(db, c.get('actor'))));
  app.get('/api/finance/wallet', async (c) => {
    const before = z.string().min(1).max(512).optional().safeParse(c.req.query('before'));
    if (!before.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await walletPage(db, c.get('actor'), before.data));
  });
  app.get('/api/finance/reports', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = period.safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await reports(db, actor.tenant, parsed.data));
  });
  app.get('/api/finance/reversals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.optional().safeParse(c.req.query('id'));
    if (!id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await reversals(db, actor.tenant, id.data ?? null));
  });
  app.post('/api/finance/reversals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({ id: uuid, reason: z.string().trim().min(1).max(500) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return change(() => reverse(db, actor, input.data.id, input.data.reason));
  });
  app.get('/api/finance', async (c) => c.json(await finance(db, c.get('actor'))));
  app.post('/api/finance/relations', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = relation.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return change(() => relate(db, actor.tenant, parsed.data));
  });
  app.post('/api/withdrawals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const parsed = withdrawal.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
    return change(() => requestWithdrawal(db, actor, parsed.data.requestId, parsed.data.cents));
  });
  app.post('/api/withdrawals/:id/:action', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    if (id.success && c.req.param('action') === 'send') {
      const input = z
        .strictObject({ confirm: z.literal(true), cents: z.string().regex(/^[1-9]\d{0,18}$/) })
        .safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ code: 'INVALID' }, 400);
      return change(() => sendPayout(db, actor, id.data, input.data.cents));
    }
    const action = z.enum(['approve', 'reject', 'pay']).safeParse(c.req.param('action'));
    if (!id.success || !action.success) return c.json({ code: 'INVALID' }, 400);
    let ref: string | null = null;
    if (action.data === 'pay') {
      const parsed = payment.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ code: 'INVALID' }, 400);
      ref = parsed.data.reference;
    }
    return change(() => review(db, actor, id.data, action.data, ref));
  });
}
