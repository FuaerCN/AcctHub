import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { dueTenants, processNext } from '../../packages/jobs/timeline.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('缺少 DATABASE_URL');
const client = postgres(url, { max: 2, connect_timeout: 5, connection: { statement_timeout: 15000 } });
const db = drizzle(client);
let stopping = false;
function stop() {
  stopping = true;
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  while (!stopping) {
    let idle = true;
    try {
      for (const tenant of await dueTenants(db)) {
        if (stopping) break;
        const result = await processNext(db, tenant);
        if (result !== 'empty') idle = false;
        if (result === 'dead' || result === 'failed')
          console.error(JSON.stringify({ task: 'timeline', result }));
      }
    } catch {
      console.error(JSON.stringify({ task: 'timeline', result: 'poll_failed' }));
      idle = true;
    }
    if (idle && !stopping) await delay(1000);
  }
} finally {
  await client.end({ timeout: 5 });
}
