import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Actor } from '../../packages/store/index.ts';
import {
  accept,
  acceptance,
  decision,
  invitation,
  partnershipList,
  priceDecision,
  propose,
  returnAction,
  settleBooks,
  settlementInput,
  shopEconomy,
  supplyReturn,
  syncInput,
  syncListing,
  terminate,
} from '../../packages/store/partnerships.ts';
import { priceInput } from '../../packages/store/supply-price.ts';

export function installPartnerships(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.use('/api/partnerships/*', async (c, next) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin' || actor.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    await next();
  });
  app.get('/api/partnerships', async (c) => c.json(await partnershipList(db, c.get('actor'))));
  app.get('/api/partnerships/economy', async (c) => {
    const days = Number(c.req.query('days') ?? 30);
    if (days !== 7 && days !== 30 && days !== 90) return c.json({ code: 'INVALID' }, 400);
    c.header('Cache-Control', 'private, no-store');
    return c.json(await shopEconomy(db, c.get('actor'), days));
  });
  app.post('/api/partnerships/:id/price', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')),
      input = priceInput.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await priceDecision(db, c.get('actor'), id.data, input.data));
  });
  app.post('/api/partnerships', async (c) => {
    const v = invitation.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await propose(db, c.get('actor'), v.data));
  });
  app.post('/api/partnerships/:id/accept', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')),
      v = acceptance.safeParse(await c.req.json().catch(() => null));
    if (!v.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await accept(db, c.get('actor'), id.data, v.data));
  });
  app.post('/api/partnerships/:id/sync', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')),
      v = syncInput.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await syncListing(db, c.get('actor'), id.data, v.data));
  });
  app.post('/api/partnerships/settle', async (c) => {
    const v = settlementInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await settleBooks(db, c.get('actor'), v.data));
  });
  app.post('/api/partnerships/:id/return', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const input = returnAction.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await supplyReturn(db, c.get('actor'), id.data, input.data));
  });
  app.post('/api/partnerships/:id/end', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')),
      v = decision.safeParse(await c.req.json().catch(() => null));
    if (!v.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await terminate(db, c.get('actor'), id.data, v.data));
  });
}
