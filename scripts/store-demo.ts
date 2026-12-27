import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { fixture } from './store-fixture.ts';

const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.pathname !== '/accthub_demo')
  throw new Error('演示数据仅支持本地 accthub_demo 库');
const client = postgres(url.href, { connection: { 'accthub.tenant': 'system' } });
try {
  const { slug, email, password } = await fixture(drizzle(client));
  console.info('仅限本地演示，请保存租户、邮箱和密码', { slug, email, password });
} finally {
  await client.end();
}
