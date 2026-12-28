import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { verifyAtStartup } from '../../packages/database/availability.ts';
import { platformDatabase } from '../../packages/database/scope.ts';
import { verifyDataKeys } from '../../packages/keys/index.ts';
import { verifyKeyRing } from '../../packages/store/keyring.ts';
import { createApp } from './app.ts';
import { networkPolicy } from './network.ts';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const allowed = networkPolicy();
const client = postgres(process.env.DATABASE_URL, {
  connect_timeout: 5,
  connection: { statement_timeout: 15000, idle_in_transaction_session_timeout: 30000 },
});
const root = drizzle(client);
const db = platformDatabase(root);
try {
  await verifyAtStartup(async () => {
    await verifyKeyRing(db);
    await verifyDataKeys(db, 'mfa');
    await verifyDataKeys(db, 'mail');
  });
} catch {
  await client.end();
  throw new Error('无法确认持久数据密钥版本，请核对三个密钥环和数据库迁移');
}
const app = createApp(root);
app.get('/readyz', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const [result] = await db.execute(
      sql`select current_user='accthub_runtime' and row_security_active('purchases') and row_security_active('ledger_entries') and not pg_is_in_recovery() and current_setting('transaction_read_only')='off' and has_table_privilege('purchases','SELECT') and not exists(select from unnest(array['tenant','event','debit','credit','cents']) as fields(col)
 where not has_column_privilege('ledger_entries',col,'INSERT')) and not has_column_privilege('ledger_entries','posted_at','INSERT') and not has_table_privilege('ledger_balances','UPDATE') as ready`
    );
    if (result?.ready) return c.json({ ready: true });
  } catch {
    // 数据库未就绪时不向探针返回连接或权限详情。
  }
  return c.json({ ready: false }, 503);
});
app.use('/*', serveStatic({ root: './apps/web/dist' }));
const document = readFileSync('./apps/web/dist/index.html', 'utf8');
app.get('*', (c) => {
  if (
    c.req.path === '/api' ||
    c.req.path.startsWith('/api/') ||
    c.req.path.startsWith('/assets/') ||
    !c.req.header('accept')?.includes('text/html')
  )
    return c.notFound();
  c.header('Cache-Control', 'no-cache');
  return c.html(document);
});
const server = serve({
  fetch: (request, env) =>
    allowed(request, env.incoming.socket.remoteAddress)
      ? app.fetch(request, env)
      : Response.json({ code: 'FORBIDDEN' }, { status: 403, headers: { 'Cache-Control': 'no-store' } }),
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3100),
});
server.once('listening', () => process.send?.(server.address()));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => void client.end()));
