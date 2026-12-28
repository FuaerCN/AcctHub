import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { permissions } from '../../packages/branches/governance.ts';
import type { Actor } from '../../packages/store/index.ts';
import {
  copyInput,
  copyListing,
  decideListing,
  decisionInput,
  listings,
  policyInput,
  setListingPolicy,
} from '../../packages/store/listings.ts';

export function installListings(app: Hono<{ Variables: { actor: Actor } }>, platform: Db, db: Db) {
  app.get('/api/manage/listings', async (c) => c.json(await listings(platform, c.get('actor'))));
  app.post('/api/manage/listings', async (c) => {
    const action = policyInput.or(decisionInput).safeParse(await c.req.json().catch(() => null));
    if (!action.success) return c.json({ code: 'INVALID' }, 400);
    const a = c.get('actor');
    return c.json(
      'mode' in action.data
        ? await setListingPolicy(platform, a, action.data)
        : await decideListing(platform, a, action.data)
    );
  });
  app.post('/api/manage/listings/copy', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty || !(await permissions(platform, a.tenant)).products)
      return c.json({ code: 'FORBIDDEN' }, 403);
    const input = copyInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await copyListing(db, a, input.data));
  });
}
