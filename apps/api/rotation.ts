import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { KeyFailure, keyStatus, rotateData } from '../../packages/keys/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { ring, rotate, status } from '../../packages/store/keyring.ts';

const version = z.int().positive().max(999999999);
export function installRotation(app: Hono<{ Variables: { actor: Actor } }>, db: Db) {
  for (const scope of ['mfa', 'mail'] as const) {
    const path = `/api/manage/${scope}-keys`;
    app.get(path, async (c) => {
      const actor = c.get('actor');
      if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
      try {
        return c.json(await keyStatus(db, scope, actor.tenant));
      } catch (e) {
        if (e instanceof KeyFailure) return c.json({ code: e.message }, 409);
        throw e;
      }
    });
    app.post(path, async (c) => {
      const actor = c.get('actor');
      if (actor.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
      const input = z
        .strictObject({ version, next: version })
        .safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ code: 'INVALID' }, 400);
      try {
        return c.json(
          await rotateData(db, scope, actor.tenant, actor.buyer, input.data.version, input.data.next)
        );
      } catch (e) {
        if (e instanceof KeyFailure) return c.json({ code: e.message }, 409);
        throw e;
      }
    });
  }
  const path = '/api/manage/card-keys';
  app.get(path, async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const keys = ring();
    const state = await status(db, a.tenant, keys);
    return c.json({
      ...state,
      available: [...keys.keys()].filter((v) => v > state.version).sort((a, b) => a - b),
    });
  });
  app.post(path, async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const cmd = z.strictObject({ version, next: version }).safeParse(await c.req.json().catch(() => null));
    if (!cmd.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await rotate(db, a.tenant, a.buyer, cmd.data.version, cmd.data.next));
  });
}
