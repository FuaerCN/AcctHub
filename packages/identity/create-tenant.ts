import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createTenant } from './index.ts';

const [slug, email] = process.argv.slice(2);
const password = process.env.ACCT_ADMIN_PASSWORD;
const url = process.env.DATABASE_URL;
if (!url || !password || !slug || !email)
  throw new Error('请设置 DATABASE_URL 和 ACCT_ADMIN_PASSWORD 并提供租户名及管理员邮箱');
const client = postgres(url, { connection: { 'accthub.tenant': 'system' }, max: 1 });
try {
  const { tenant, buyer } = await createTenant(drizzle(client), slug, email, password);
  console.log(JSON.stringify({ tenant, buyer }));
} catch {
  console.error('租户创建失败，请检查连接、租户唯一性、邮箱及密码长度（12 至 128 字符）');
  process.exitCode = 1;
} finally {
  await client.end();
}
