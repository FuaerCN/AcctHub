import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from './app.ts';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const client = postgres(process.env.DATABASE_URL);
const app = createApp(drizzle(client));
app.use('/*', serveStatic({ root: './apps/web/dist' }));
const server = serve({
  fetch: app.fetch,
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3100),
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => void client.end()));
