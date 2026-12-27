import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { fixture } from './store-fixture.ts';

const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.pathname !== '/accthub_demo')
  throw new Error('演示数据仅支持本地 accthub_demo 库');
const client = postgres(url.href);
try {
  const { token } = await fixture(drizzle(client));
  console.info('本地测试会话串，有效期一小时', token);
} finally {
  await client.end();
}
