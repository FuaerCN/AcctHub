import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { formDefinition } from '../../packages/contracts/forms.ts';
import { uuid } from '../../packages/contracts/store.ts';
import { getForm, orderAnswers, setForm } from '../../packages/store/forms.ts';
import type { Actor } from '../../packages/store/index.ts';

export function installForms(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  app.get('/api/forms/:sku', async (c) => {
    const sku = uuid.safeParse(c.req.param('sku'));
    if (!sku.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await getForm(db, c.get('actor').tenant, sku.data));
  });
  app.get('/api/manage/forms/:sku', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    if (!sku.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await getForm(db, actor.tenant, sku.data, true));
  });
  app.post('/api/manage/forms/:sku', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const sku = uuid.safeParse(c.req.param('sku'));
    const input = formDefinition.safeParse(await c.req.json().catch(() => null));
    if (!sku.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    await setForm(db, actor, sku.data, input.data);
    return c.json({ ok: true });
  });
  app.post('/api/manage/orders/:id/answers', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = c.get('actor');
    if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const id = uuid.safeParse(c.req.param('id'));
    const input = z.strictObject({ reveal: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success) return c.json({ code: 'INVALID' }, 400);
    const result = await orderAnswers(db, actor, id.data, input.data.reveal);
    return result ? c.json(result) : c.json({ code: 'NOT_FOUND' }, 404);
  });
}
