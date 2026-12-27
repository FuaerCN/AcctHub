import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { runSentinel } from '../packages/finance/sentinel.ts';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const client = postgres(process.env.DATABASE_URL, { connection: { 'accthub.tenant': 'system' }, max: 1 });
try {
  const result = await runSentinel(drizzle(client));
  console.info('账本巡检完成', result);
  if (result.alerts > 0 || result.skipped > 0) process.exitCode = 1;
} finally {
  await client.end();
}
