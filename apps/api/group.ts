import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { formAnswers } from '../../packages/contracts/forms.ts';
import { uuid } from '../../packages/contracts/store.ts';
import { createGroup, joinGroup, listGroups } from '../../packages/group/index.ts';
import type { Actor } from '../../packages/store/index.ts';

const cents = z.string().regex(/^[1-9]\d{0,11}$/);
const create = z.strictObject({
  sku: uuid,
  price: cents,
  goal: z.int().min(2).max(50),
  deadline: z.iso.datetime({ offset: true }),
});
const join = z.strictObject({ expectedCents: cents, form: formAnswers.optional() });
export function installGroup(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/groups', async (c) => c.json({ items: await listGroups(db, c.get('actor')) }));
  app.post('/api/groups', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = create.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await createGroup(db, actor, input.data));
  });
  app.post('/api/groups/:id/join', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    const input = join.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await joinGroup(db, actor, id.data, input.data.expectedCents, input.data.form));
  });
}
