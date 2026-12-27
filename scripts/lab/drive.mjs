import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { inspect } from '../../packages/finance/reconcile.ts';
import { createTenant, issueSession } from '../../packages/identity/index.ts';

const sql = postgres(process.env.DATABASE_URL, {
  connection: { 'accthub.tenant': 'system' },
  max: 4,
  connect_timeout: 5,
});
const db = drizzle(sql);
const origin = process.env.STORE_ORIGIN;
const [mode, ...modules] = process.argv.slice(2);
try {
  if (mode === 'configure') {
    const specs = {};
    for (const name of modules) {
      const { configure, hosts } = await import(`./${name}.mjs`);
      const { tenant, buyer } = await createTenant(db, name, `${name}@example.org`, randomUUID());
      const seed = name === 'settlement' ? postgres(process.env.LAB_SEED_URL, { max: 1 }) : undefined;
      try {
        const { env, config } = await configure({ tenant, buyer, sql, db, seed });
        specs[name] = { tenant, buyer, env, config, hosts };
      } finally {
        await seed?.end();
      }
    }
    console.log(`LAB_CONFIG=${JSON.stringify(specs)}`);
  } else {
    let ready = false;
    for (let n = 0; n < 40; n++) {
      try {
        const response = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2000) });
        if (response.ok && (await response.json()).ready) {
          ready = true;
          break;
        }
      } catch {
        /* 等待服务就绪 */
      }
      await wait(500);
    }
    assert(ready, '实验 API 未就绪');
    const specs = JSON.parse(process.env.LAB_SCENARIOS);
    for (const name of modules) {
      const { exercise } = await import(`./${name}.mjs`);
      const { tenant, buyer, config } = specs[name];
      const token = await issueSession(db, tenant, buyer);
      async function call(path, body, expected = 200) {
        const url = new URL(path, origin);
        assert.equal(url.origin, origin);
        const res = await fetch(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000),
          redirect: 'error',
        });
        const data = await res.json();
        assert.equal(res.status, expected, `${url.pathname} 返回 ${res.status} ${data?.code ?? ''}`);
        return data;
      }
      console.log('开始验证', name);
      await exercise({ tenant, buyer, config, sql, db, call, token, origin });
      console.log('完成验证', name);
    }
    for (const { tenant } of await sql`select tenant from tenants`) {
      const check = await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' });
      assert.equal(check.count, 0, JSON.stringify(check.samples));
    }
    console.log('全部实验租户账本与业务凭证核对通过');
  }
} finally {
  await sql.end();
}
