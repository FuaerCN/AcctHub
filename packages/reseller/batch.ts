import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { formAnswers } from '../contracts/forms.ts';
import { captureForm } from '../store/forms.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { place, read } from './index.ts';

export const batchInput = z
  .strictObject({
    requestId: z.uuid().toLowerCase(),
    items: z
      .array(
        z.strictObject({
          form: formAnswers.optional(),
          sku: z.uuid().toLowerCase(),
          quantity: z.int().min(1).max(20),
          expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
        })
      )
      .min(1)
      .max(20),
  })
  .refine((v) => v.items.reduce((n, item) => n + item.quantity, 0) <= 20);
export async function wallet(db: Db, { tenant, buyer }: Actor) {
  const [row] = await db.execute<{ cents: string }>(
    sql`select cents::text from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}`
  );
  return { currency: 'CNY', cents: row?.cents ?? '0' };
}
export async function batchRead(tx: Db, actor: Actor, requestId: string, signature?: string) {
  const [batch] = await tx.execute<{
    signature: string;
    children: string[];
  }>(sql`select signature,children from reseller_batches
 where tenant=${actor.tenant} and buyer=${actor.buyer} and request_id=${requestId}`);
  if (!batch) return;
  if (signature && batch.signature !== signature) throw new Conflict('REQUEST_CHANGED');
  const items = [];
  for (const child of batch.children) {
    const item = await read(tx, actor, child);
    if (!item) throw new Conflict('CONFLICT');
    items.push(item);
  }
  return { requestId, items };
}
export async function batchPlace(tx: Db, actor: Actor, input: z.infer<typeof batchInput>) {
  const { tenant, buyer } = actor;
  const { requestId } = input;
  const signature = createHash('sha256')
    .update(
      JSON.stringify(
        input.items.map(({ sku, quantity, expectedCents }) => ({ sku, quantity, expectedCents }))
      )
    )
    .digest('hex');
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([tenant, buyer, requestId])},0))`
  );
  const prior = await batchRead(tx, actor, requestId, signature);
  if (prior) {
    let i = 0;
    for (const { quantity, ...line } of input.items) {
      for (let j = 0; j < quantity; j++) {
        const child = prior.items[i++];
        if (line.form) await captureForm(tx, actor, { ...line, requestId: child.requestId }, true);
      }
    }
    return prior;
  }
  if (
    (
      await tx.execute(
        sql`select from purchases where tenant=${tenant} and buyer=${buyer} and request_id=${requestId}`
      )
    ).length
  )
    throw new Conflict('REQUEST_CHANGED');
  const lines = input.items.flatMap(({ quantity, ...line }) =>
    Array.from({ length: quantity }, () => ({ ...line, requestId: randomUUID() }))
  );
  const ids = sql.join(
    input.items.map((i) => sql`${i.sku}::uuid`),
    sql`,`
  );
  await tx.execute(
    sql`select sku from offers where tenant=${tenant} and sku in (${ids}) order by sku for update`
  );
  const items = [];
  for (const line of lines) items.push(await place(tx, actor, line));
  await tx.execute(sql`insert into reseller_batches(tenant,buyer,request_id,signature,children)
 values(${tenant},${buyer},${requestId},${signature},array[${sql.join(
   lines.map((i) => sql`${i.requestId}::uuid`),
   sql`,`
 )}])`);
  return { requestId, items };
}
