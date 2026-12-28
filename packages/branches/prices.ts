import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { change } from '../store/catalog.ts';
import { Conflict } from '../store/conflict.ts';
import { editProduct, saveProduct } from '../store/editor.ts';
import { prefs, updatePreferences } from './desk.ts';

export const priceInput = prefs.extend({
  items: z
    .array(
      z.strictObject({
        sku: z.uuid().toLowerCase(),
        version: z.int().positive(),
        price: z.string().regex(/^[1-9]\d{0,11}$/),
      })
    )
    .min(1)
    .max(100)
    .refine((a) => new Set(a.map((x) => x.sku)).size === a.length),
});
export const styleInput = prefs.extend({ product: editProduct.refine((p) => !!p.sku) });
type Actor = { tenant: string; buyer: string };
export async function apply(
  db: Db,
  actor: Actor,
  input: z.infer<typeof priceInput> | z.infer<typeof styleInput>
) {
  return db.transaction(async (tx) => {
    if ('product' in input) {
      await saveProduct(tx, actor, input.product);
    } else {
      for (const { sku, version, price } of input.items.sort((a, b) => a.sku.localeCompare(b.sku))) {
        const [before] = await tx.execute<{ title: string; cost: string; available: number }>(
          sql`select title,cost::text,available from offers where tenant=${actor.tenant} and sku=${sku} and version=${version} and archived_at is null for update`
        );
        if (!before) throw new Conflict('STALE');
        await change(tx, actor, { mode: 'update', sku, version, item: { ...before, price } });
      }
    }
    const result = await updatePreferences(tx, actor.tenant, input);
    if (!result) throw new Conflict('STALE');
    return { ok: true };
  });
}
