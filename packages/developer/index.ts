import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { bindAgentTenant } from '../database/scope.ts';
import { wallet } from '../reseller/batch.ts';
import { place, products, read } from '../reseller/index.ts';
import { captureForm } from '../store/forms.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { SupportError, submit } from '../support/index.ts';
import {
  type createInput,
  type Operation,
  orderInput,
  routes,
  type Scope,
  supportInput,
} from './contract.ts';

const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const token = () => `app_${randomBytes(32).toString('hex')}`;
type Application = Actor & { id: string; scopes: Scope[]; sandbox: boolean; parent: string | null };
async function parentKey(tx: Db, { tenant, buyer }: Actor, sandbox: boolean) {
  if (sandbox) return null;
  const [row] = await tx.execute<{ id: string }>(sql`SELECT id FROM reseller_keys
    WHERE tenant=${tenant} AND buyer=${buyer} AND revoked_at IS NULL FOR SHARE`);
  if (!row) throw new Conflict('UNAVAILABLE');
  return row.id;
}
export function create(db: Db, a: Actor, input: z.infer<typeof createInput>) {
  return db.transaction(async (tx) => {
    const { tenant, buyer } = a;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`apps:${tenant}:${buyer}`},0))`);
    const parent = await parentKey(tx, a, input.sandbox);
    const key = token();
    const [created] = await tx.execute<{
      id: string;
    }>(sql`INSERT INTO developer_apps(tenant,buyer,label,sandbox,parent,digest,scopes)
      SELECT ${tenant},${buyer},${input.label},${input.sandbox},${parent},${digest(key)},string_to_array(${input.scopes.join(',')},',')
      WHERE (SELECT count(*) FROM developer_apps WHERE tenant=${tenant} AND buyer=${buyer} AND revoked_at IS NULL)<12
      RETURNING id`);
    if (!created) throw new Conflict('CONFLICT');
    return { id: created.id, key };
  });
}
export function rotate(db: Db, a: Actor, id: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{ sandbox: boolean }>(sql`SELECT sandbox FROM developer_apps
      WHERE tenant=${a.tenant} AND buyer=${a.buyer} AND id=${id} AND revoked_at IS NULL FOR UPDATE`);
    if (!row) throw new Conflict('NOT_FOUND');
    const parent = await parentKey(tx, a, row.sandbox);
    const key = token();
    await tx.execute(sql`UPDATE developer_apps SET parent=${parent},digest=${digest(key)},rotated_at=clock_timestamp()
      WHERE tenant=${a.tenant} AND id=${id}`);
    return { id, key };
  });
}
export async function revoke(db: Db, { tenant, buyer }: Actor, id: string) {
  const changed =
    await db.execute(sql`UPDATE developer_apps SET revoked_at=coalesce(revoked_at,clock_timestamp())
    WHERE tenant=${tenant} AND buyer=${buyer} AND id=${id} RETURNING id`);
  if (!changed.length) throw new Conflict('NOT_FOUND');
}

export async function overview(db: Db, { tenant, buyer }: Actor) {
  const apps = await db.execute(sql`SELECT a.id,a.label,a.sandbox,a.scopes,a.rotated_at AS rotated,
    (a.sandbox OR k.id IS NOT NULL) AS active,stats.total,stats.errors
    FROM developer_apps a LEFT JOIN reseller_keys k ON k.id=a.parent AND k.buyer=a.buyer AND k.tenant=a.tenant AND k.revoked_at IS NULL
    CROSS JOIN LATERAL(SELECT count(*)::int AS total,count(*) FILTER(WHERE status>=400)::int AS errors FROM developer_calls
      WHERE tenant=a.tenant AND app_id=a.id AND occurred_at>=now()-interval '24 hours') stats
    WHERE a.tenant=${tenant} AND a.buyer=${buyer} AND a.revoked_at IS NULL ORDER BY a.created_at DESC LIMIT 12`);
  const calls =
    await db.execute(sql`SELECT a.label,c.operation,c.status,c.request_id AS "requestId",c.occurred_at AS at
    FROM developer_apps a CROSS JOIN LATERAL(
      SELECT operation,status,request_id,occurred_at FROM developer_calls WHERE tenant=a.tenant AND app_id=a.id
      ORDER BY occurred_at DESC LIMIT 30) c
    WHERE a.tenant=${tenant} AND a.buyer=${buyer} ORDER BY c.occurred_at DESC LIMIT 30`);
  return { apps, calls };
}

const sample = {
  sku: '018dec73-3fa9-78ab-9ee2-71c749a6e57c',
  kind: 'license',
  title: '演示授权',
  price: '100',
  warrantyDays: 7,
};
async function sandbox(tx: Db, a: Application, op: Operation, ref: string | undefined, body: unknown) {
  const { tenant, id } = a;
  const [s] = await tx.execute<{ used: number }>(
    sql`SELECT count(*)::int AS used FROM developer_sandbox WHERE tenant=${tenant} AND app_id=${id}`
  );
  const product = { ...sample, available: 100 - s.used };
  if (op === 'products') return { products: [product] };
  if (op === 'stock') return ref === sample.sku ? product : null;
  if (op === 'wallet') return { currency: 'CNY', cents: String(product.available * 100) };
  if (op === 'place') {
    const order = orderInput.parse(body);
    if (order.form) throw new Conflict('INVALID');
    if (order.sku.toLowerCase() !== sample.sku) throw new Conflict('NOT_FOUND');
    if (order.expectedCents !== sample.price) throw new Conflict('PRICE_CHANGED');
    if (product.available > 0)
      await tx.execute(sql`INSERT INTO developer_sandbox(tenant,app_id,request_id)
      VALUES(${tenant},${id},${ref}) ON CONFLICT DO NOTHING`);
  }
  const [row] = await tx.execute<{
    id: string;
    revision: number;
  }>(sql`SELECT id,revision FROM developer_sandbox
    WHERE tenant=${tenant} AND app_id=${id} AND request_id=${ref}`);
  if (!row && op === 'place') throw new Conflict('SOLD_OUT');
  if (!row) return null;
  if (op === 'events') return { events: [] };
  if (op === 'delivery') return { delivery: row.id };
  if (op === 'support') return { revision: row.revision, state: row.revision ? 'message' : 'none' };
  if (op === 'message') {
    if (supportInput.parse(body).revision !== row.revision) throw new Conflict('CONFLICT');
    await tx.execute(sql`UPDATE developer_sandbox SET revision=revision+1
      WHERE tenant=${tenant} AND app_id=${id} AND request_id=${ref}`);
    return { revision: row.revision + 1, state: 'message' };
  }
  return {
    requestId: ref,
    sku: sample.sku,
    price: sample.price,
    payment: 'paid',
    fulfillment: 'claimed',
    refund: 'none',
  };
}

async function live(tx: Db, a: Application, op: Operation, ref: string | undefined, body: unknown) {
  const { tenant, buyer, id } = a;
  if (op === 'products' || op === 'stock') {
    const list = await products(tx, a);
    return op === 'products' ? { products: list } : (list.find((p) => p.sku === ref) ?? null);
  }
  if (op === 'wallet') return wallet(tx, a);
  if (!ref) throw new Conflict('INVALID');
  // 外部请求号按应用隔离，内部订单使用单独的服务端请求号，避免读取代理的其他交易。
  const [prior] = await tx.execute<{
    internal_id: string;
    order_id: string;
  }>(sql`SELECT internal_id,order_id FROM developer_orders
    WHERE tenant=${tenant} AND app_id=${id} AND request_id=${ref}`);
  if (!prior && op !== 'place') return null;
  if (op === 'place' && !prior) {
    const input = orderInput.parse(body);
    const internal = randomUUID();
    const result = await place(tx, a, {
      sku: input.sku.toLowerCase(),
      requestId: internal,
      form: input.form,
      expectedCents: input.expectedCents,
    });
    await tx.execute(sql`INSERT INTO developer_orders(tenant,app_id,request_id,internal_id,order_id)
      VALUES(${tenant},${id},${ref},${internal},${result.order.id})`);
  }
  if (op === 'events') {
    const events = await tx.execute(sql`SELECT id,state,status,attempts,
      to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM hook_deliveries WHERE tenant=${tenant} AND order_id=${prior.order_id}
      ORDER BY occurred_at,id`);
    return { events };
  }
  if (op === 'delivery') {
    const result = await read(tx, a, prior.internal_id);
    return result ? { delivery: result.delivery } : null;
  }
  if (op === 'message') {
    const data = supportInput.parse(body);
    await submit(tx, a, {
      orderId: prior.order_id,
      action: 'message',
      body: data.body,
      revision: data.revision,
    });
    return { revision: data.revision + 1, state: 'message' };
  }
  if (op === 'support') {
    const [state] = await tx.execute(sql`SELECT revision,action AS state FROM support_events
      WHERE tenant=${tenant} AND order_id=${prior.order_id} ORDER BY revision DESC LIMIT 1`);
    return state ?? { revision: 0, state: 'none' };
  }
  const [order] = await tx.execute<{ sku: string; price: string; state: string }>(sql`
    SELECT p.sku,p.price::text,CASE WHEN r.order_id IS NULL THEN p.state ELSE 'revoked' END AS state
    FROM developer_orders d JOIN purchases p ON p.tenant=d.tenant AND p.id=d.order_id
    LEFT JOIN order_reversals r ON r.tenant=p.tenant AND r.order_id=p.id
    WHERE d.tenant=${tenant} AND d.app_id=${id} AND d.request_id=${ref} AND p.buyer=${buyer} AND p.channel='reseller'`);
  if (!order) return null;
  if (op === 'place') {
    const input = orderInput.parse(body);
    if (prior && input.form)
      await captureForm(
        tx,
        a,
        { ...input, sku: input.sku.toLowerCase(), requestId: prior.internal_id },
        true
      );
    if (order.sku !== input.sku.toLowerCase() || order.price !== input.expectedCents)
      throw new Conflict('REQUEST_CHANGED');
  }
  const refunded = order.state === 'refunded' || order.state === 'revoked';
  return {
    requestId: ref,
    sku: order.sku,
    price: order.price,
    fulfillment: order.state,
    payment: refunded ? 'refunded' : 'paid',
    refund: refunded ? 'refunded' : 'none',
  };
}

const failure = (status: number, code: string) => ({ status, body: { code } });
export function invoke(db: Db, key: string, op: Operation, param: string | undefined, body: unknown) {
  return db.transaction(async (tx) => {
    const [app] =
      await tx.execute<Application>(sql`SELECT a.tenant,a.buyer,a.id,a.scopes,a.sandbox,a.parent,u.role
      FROM developer_apps a JOIN accounts u ON u.tenant=a.tenant AND u.buyer=a.buyer
      WHERE a.digest=${digest(key)} AND a.revoked_at IS NULL AND u.role='agent' AND NOT u.suspended FOR SHARE OF a,u`);
    if (!app) return failure(401, 'UNAUTHORIZED');
    await bindAgentTenant(tx, app.tenant);
    if (!app.sandbox) {
      const matches =
        await tx.execute(sql`SELECT FROM reseller_keys WHERE tenant=${app.tenant} AND buyer=${app.buyer}
        AND id=${app.parent} AND revoked_at IS NULL FOR SHARE`);
      if (!matches.length) return failure(401, 'UNAUTHORIZED');
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`developer:${app.id}`},0))`);
    const [rate] =
      await tx.execute(sql`SELECT FROM developer_calls WHERE tenant=${app.tenant} AND app_id=${app.id}
      AND occurred_at>statement_timestamp()-interval '1 minute' OFFSET 119 LIMIT 1`);
    if (rate) return failure(429, 'RATE_LIMITED');
    const route = routes[op];
    const input = route.input?.safeParse(body);
    const raw = op === 'place' ? orderInput.safeParse(body).data?.requestId : param;
    const ref = z.uuid().toLowerCase().safeParse(raw).data;
    let outcome: { status: number; body: unknown };
    if (!app.scopes.includes(route.scope)) outcome = failure(403, 'FORBIDDEN');
    else if ((input && !input.success) || ((route.path.includes(':') || op === 'place') && !ref))
      outcome = failure(400, 'INVALID');
    else {
      try {
        outcome = await tx.transaction(async (nested) => {
          const result = await (app.sandbox ? sandbox : live)(nested, app, op, ref, input?.data);
          return result === null
            ? failure(404, 'NOT_FOUND')
            : { status: 200, body: route.output.parse(result) };
        });
      } catch (error) {
        if (error instanceof Conflict || error instanceof SupportError) {
          const code = error.message;
          outcome = failure(
            code === 'FORBIDDEN'
              ? 403
              : code === 'NOT_FOUND'
                ? 404
                : code === 'FULFILLMENT_LIMIT'
                  ? 429
                  : 409,
            code
          );
        } else if (
          error instanceof Error &&
          error.cause instanceof Error &&
          'constraint_name' in error.cause &&
          ['ledger_wallet_nonnegative', 'trading_paused'].includes(String(error.cause.constraint_name))
        ) {
          outcome = failure(
            409,
            error.cause.constraint_name === 'trading_paused' ? 'PAUSED' : 'INSUFFICIENT'
          );
        } else throw error;
      }
    }
    await tx.execute(sql`INSERT INTO developer_calls(tenant,app_id,operation,status,request_id)
      VALUES(${app.tenant},${app.id},${op},${outcome.status},${op === 'stock' ? null : (ref ?? null)})`);
    return outcome;
  });
}
