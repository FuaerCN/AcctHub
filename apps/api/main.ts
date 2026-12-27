import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from './app.ts';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const client = postgres(process.env.DATABASE_URL, {
  connect_timeout: 5,
  connection: { statement_timeout: 15000, idle_in_transaction_session_timeout: 30000 },
});
const db = drizzle(client);
const app = createApp(db);
app.get('/readyz', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const [result] = await db.execute(
      sql`select current_user='accthub_runtime' and has_table_privilege('purchases','SELECT') and has_table_privilege('ledger_entries','INSERT') and not has_table_privilege('ledger_balances','UPDATE') as ready`
    );
    if (result?.ready) return c.json({ ready: true });
  } catch {
    // 数据库未就绪时不向探针返回连接或权限详情。
  }
  return c.json({ ready: false }, 503);
});
app.use('/*', serveStatic({ root: './apps/web/dist' }));
const server = serve({
  fetch: app.fetch,
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3100),
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => void client.end()));
