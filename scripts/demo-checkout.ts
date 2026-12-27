import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { z } from 'zod';
import { inspect } from '../packages/finance/reconcile.ts';
import { createTenant } from '../packages/identity/index.ts';
import { balance } from '../packages/ledger/index.ts';
import { formatCny, parseCny } from '../packages/money/index.ts';
import { confirm, gateways, parseSession } from '../packages/payments/index.ts';

function database() {
  const raw = process.env.DEMO_DATABASE_URL;
  if (process.env.NODE_ENV !== 'development' || !raw || !URL.canParse(raw))
    throw new Error('请显式配置开发环境和 DEMO_DATABASE_URL');
  const url = new URL(raw);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/accthub_demo' ||
    url.search ||
    url.hash ||
    url.username !== 'accthub_runtime'
  )
    throw new Error('仅允许本机 accthub_demo 专用运行角色');
  return postgres({
    connection: { 'accthub.tenant': 'system' },
    host: '127.0.0.1',
    port: Number(url.port || 5432),
    database: 'accthub_demo',
    username: 'accthub_runtime',
    password: decodeURIComponent(url.password),
    connect_timeout: 5,
  });
}
const html = (body: string) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>本机模拟收银台</title>
<style>
body{font:16px/1.6 system-ui;color:#163436;background:#eff5f5;margin:0}
main{max-width:32rem;margin:8vh auto;background:white;padding:2rem;border-radius:1rem}
label,input,button{display:block;font:inherit}input,button{box-sizing:border-box;padding:.7rem 1rem;width:100%;margin:.7rem 0;border-radius:.6rem;border:1px solid #b3c8c6}
button{color:white;background:#006155;border:0;cursor:pointer}button[value=cancel]{background:#e4edeb;color:#163436}
strong{font-size:1.6rem}small{overflow-wrap:anywhere;color:#41716e}a{color:#006155}
</style><main><small>ACCTHUB · 本地开发</small><h1>模拟收银台</h1><p>仅操作独立演示钱包，不会扣取真实款项。</p>${body}</main></html>`;
const create = z.strictObject({
  requestId: z.uuid(),
  amount: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/),
});
const decide = z.strictObject({ decision: z.enum(['pay', 'cancel']) });
type Row = { id: string; cents: string; state: 'paid' | 'pending' | 'expired' };

export async function startDemo() {
  const client = database();
  try {
    const db = drizzle(client);
    const [check] = await db.execute(
      sql`SELECT current_database()='accthub_demo' AND current_user='accthub_runtime' AS allowed`
    );
    if (!check?.allowed) throw new Error('拒绝连接非演示库或高权限角色');
    const { tenant, buyer } = await createTenant(
      db,
      `demo-${randomUUID()}`,
      'cashier@example.invalid',
      randomUUID()
    );
    const merchant = `acct_demo${tenant.replaceAll('-', '')}`;
    // 仅复用支付会话解析与确认，不调用任何渠道客户端。
    const [gateway] = gateways(
      JSON.stringify([
        {
          tenant,
          merchant,
          origin: 'http://127.0.0.1',
          secretKey: 'sk_test_localdemo',
          webhookSecret: 'whsec_localdemo',
        },
      ])
    );
    const session = (row: Row, state: Row['state']) =>
      parseSession({
        object: 'checkout.session',
        id: `cs_demo_${row.id}`,
        mode: 'payment',
        livemode: false,
        currency: 'cny',
        amount_total: Number(row.cents),
        metadata: { tenant, buyer, merchant, topup: row.id },
        client_reference_id: row.id,
        payment_intent: state === 'paid' ? `pi_demo_${row.id}` : null,
        payment_status: state === 'paid' ? 'paid' : 'unpaid',
        status: state === 'paid' ? 'complete' : state === 'expired' ? 'expired' : 'open',
      });
    const app = new Hono();
    let origin = '';
    app.use('*', async (c, next) => {
      if (
        !origin ||
        c.req.header('Host') !== new URL(origin).host ||
        (c.req.method === 'POST' && c.req.header('Origin') !== origin)
      )
        return c.text('仅接受本机同源操作', 403);
      c.header('Cache-Control', 'no-store');
      c.header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
      );
      await next();
    });
    async function wallet() {
      const cents = await balance(db, tenant, `wallet:${buyer}`);
      const report = await inspect(db, tenant);
      return `<p>演示钱包余额 <strong id="balance">¥${formatCny(cents)}</strong></p><p id="audit">对账差异 ${report.count} 项</p>`;
    }
    app.get('/', async (c) =>
      c.html(
        html(`${await wallet()}<form action="/orders" method="post">
 <input type="hidden" name="requestId" value="${randomUUID()}"><label>充值金额（元）<input name="amount" type="number" required min="5" max="999999.99" step=".01" value="12.90"></label>
 <button>创建支付单</button></form>`)
      )
    );
    app.post('/orders', async (c) => {
      const input = create.safeParse(await c.req.parseBody({ all: true }));
      if (!input.success) return c.text('金额或请求号无效', 400);
      const cents = parseCny(input.data.amount).toString();
      if (BigInt(cents) < 500n) return c.text('最低充值五元', 400);
      const id = await db.transaction(async (tx) => {
        const [created] =
          await tx.execute<Row>(sql`INSERT INTO topups(merchant,tenant,buyer,request_id,cents,live)
 VALUES(${merchant},${tenant},${buyer},${input.data.requestId},${cents},false)
 ON CONFLICT(tenant,buyer,request_id) DO NOTHING RETURNING id,cents::text`);
        if (created) {
          await confirm(tx, gateway, session(created, 'pending'), created.id);
          return created.id;
        }
        const [prior] = await tx.execute<Row>(
          sql`SELECT id,cents::text FROM topups WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${input.data.requestId} AND NOT live AND merchant=${merchant}`
        );
        return prior?.cents === cents ? prior.id : null;
      });
      return id ? c.redirect(`/orders/${id}`, 303) : c.text('同一请求号的金额必须一致', 409);
    });
    const order = (id: string) =>
      sql`SELECT id,cents::text,state FROM topups WHERE id=${id} AND tenant=${tenant} AND buyer=${buyer} AND merchant=${merchant} AND NOT live`;
    app.get('/orders/:id', async (c) => {
      const id = z.uuid().safeParse(c.req.param('id'));
      if (!id.success) return c.notFound();
      const [row] = await db.execute<Row>(order(id.data));
      if (!row) return c.notFound();
      const status = { pending: '待支付', paid: '已到账', expired: '已取消' }[row.state];
      return c.html(
        html(`<h2>${status}</h2><small>${row.id}</small><p>充值金额 ¥${formatCny(BigInt(row.cents))}</p>${await wallet()}
 ${row.state === 'pending' ? '<form method="post"><button name="decision" value="pay">模拟支付成功</button><button name="decision" value="cancel">取消支付</button></form>' : '<a href="/">返回钱包</a>'}`)
      );
    });
    app.post('/orders/:id', async (c) => {
      const id = z.uuid().safeParse(c.req.param('id'));
      const action = decide.safeParse(await c.req.parseBody({ all: true }));
      if (!id.success || !action.success) return c.text('无效操作', 400);
      const target = action.data.decision === 'pay' ? 'paid' : 'expired';
      const accepted = await db.transaction(async (tx) => {
        const [row] = await tx.execute<Row>(sql`${order(id.data)} FOR UPDATE`);
        if (row?.state !== 'pending') return row?.state === target;
        return (await confirm(tx, gateway, session(row, target), row.id)) === target;
      });
      return accepted ? c.redirect(`/orders/${id.data}`, 303) : c.text('订单已结束', 409);
    });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('无法获取本机端口');
    }
    origin = `http://127.0.0.1:${address.port}`;
    return {
      origin,
      async close() {
        await new Promise<void>((done) => server.close(() => done()));
        await client.end();
      },
    };
  } catch (error) {
    await client.end();
    throw error;
  }
}
if (import.meta.main) {
  const demo = await startDemo();
  console.info('本机模拟收银台，仅供演示', demo.origin);
  const stop = () => demo.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
