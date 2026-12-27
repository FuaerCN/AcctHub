import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { formAnswers } from '../../packages/contracts/forms.ts';
import { uuid } from '../../packages/contracts/store.ts';
import { allowance } from '../../packages/identity/index.ts';
import { checkout, configure, rules } from '../../packages/pricing/index.ts';
import type { Actor } from '../../packages/store/index.ts';

const price = z.string().regex(/^[1-9]\d{0,11}$/);
const dates = z.iso.datetime({ offset: true });
const common = { sku: uuid, version: z.int().positive() };
const create = z.discriminatedUnion('mode', [
  z.strictObject({
    ...common,
    mode: z.literal('pick'),
    premiums: z
      .record(
        z.string().regex(/^[1-9]\d{0,17}$/),
        z.strictObject({
          label: z.string().trim().min(1).max(32),
          extra: z.string().regex(/^(0|[1-9]\d{0,7})$/),
        })
      )
      .refine((v) => Object.keys(v).length <= 100)
      .optional(),
  }),
  z.strictObject({ ...common, mode: z.enum(['ordinary', 'secret']) }),
  z.strictObject({
    ...common,
    mode: z.literal('flash'),
    price,
    starts: dates,
    ends: dates,
    quota: z.int().min(1).max(1000000),
  }),
  z.strictObject({
    ...common,
    mode: z.literal('bulk'),
    tiers: z
      .array(z.strictObject({ quantity: z.int().min(2).max(20), price }))
      .min(1)
      .max(10),
  }),
]);
const pass = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-f0-9]{48}$/);
const purchase = z.strictObject({
  form: formAnswers.optional(),
  rule: uuid,
  requestId: uuid,
  quantity: z.int().min(1).max(20),
  expectedCents: z.string().regex(/^[1-9]\d{0,13}$/),
  pass: pass.optional(),
  selection: z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .optional(),
});

export function installPricing(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/pricing', async (c) => c.json(await rules(db, c.get('actor'))));
  app.post('/api/pricing', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = create.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await configure(db, actor, input.data));
  });
  app.post('/api/pricing/unlock', async (c) => {
    const actor = c.get('actor');
    const input = z.strictObject({ pass }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    if (!(await allowance(db, `pricing:${actor.tenant}:${actor.buyer}`)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return c.json(await rules(db, actor, input.data.pass));
  });
  app.post('/api/pricing/checkout', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = purchase.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    if (input.data.pass && !(await allowance(db, `pricing:${actor.tenant}:${actor.buyer}`)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    return c.json(await checkout(db, actor, input.data));
  });
}
