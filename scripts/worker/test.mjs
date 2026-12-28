import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { unstable_dev } from 'wrangler';
import { temporaryDatabase, waitForMemory } from '../temporary-postgres.ts';
import { browserCheck } from './browser.mjs';
import { actorFor, database } from './index.ts';
import { verify } from './verify.mjs';

if (
  process.env.LOCALAPPDATA &&
  process.env.PLAYWRIGHT_BROWSERS_PATH &&
  !existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH) &&
  existsSync(`${process.env.LOCALAPPDATA}/ms-playwright`)
)
  process.env.PLAYWRIGHT_BROWSERS_PATH = `${process.env.LOCALAPPDATA}/ms-playwright`;
const release = 'apps/web/dist/assets';
if (existsSync(release))
  for (const file of readdirSync(release).filter((f) => f.endsWith('.js'))) {
    assert.doesNotMatch(
      readFileSync(`${release}/${file}`, 'utf8'),
      /admin@accthub\.dev|member@accthub\.dev|demo@accthub\.dev|demo-member|demo-reset|demo-cashier|demo-voucher|demo\/cashier|demo\/login|accthub\.demo\.seed|模拟账号登录/
    );
  }
const seed = randomBytes(32).toString('hex');
assert.equal(actorFor(seed, '2026-12-27'), actorFor(seed, '2026-12-27'));
assert.notEqual(actorFor(seed, '2026-12-27'), actorFor(seed, '2026-12-28'));
assert.throws(() => database('postgres://postgres:invalid@127.0.0.1/accthub_demo'));
assert.throws(() => database('postgres://accthub_runtime:invalid@127.0.0.1/accthub'));
const { port, password, close } = await temporaryDatabase(true);
let worker;
try {
  const runtime = randomBytes(32).toString('hex');
  execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:${port}/accthub_demo`,
      STORE_RUNTIME_PASSWORD: runtime,
    },
  });
  const revision = randomUUID();
  await waitForMemory('本地 Worker');
  worker = await unstable_dev('scripts/worker/index.ts', {
    config: 'wrangler.jsonc',
    ip: '127.0.0.1',
    port: 0,
    inspectorPort: 0,
    persist: false,
    logLevel: 'error',
    vars: {
      DEMO_REVISION: revision,
      DEMO_DATABASE_URL: `postgres://accthub_runtime:${runtime}@127.0.0.1:${port}/accthub_demo`,
    },
    experimental: { disableExperimentalWarning: true },
  });
  const origin = `http://127.0.0.1:${worker.port}`;
  assert.equal((await fetch(`${origin}/`)).status, 200);
  await verify(origin, revision);
  await waitForMemory('浏览器');
  if (process.argv.includes('--classic')) {
    const { classicBrowser } = await import('./classic-browser.mjs');
    await classicBrowser(origin);
  } else await browserCheck(origin);
} finally {
  try {
    await worker?.stop();
  } finally {
    close();
  }
}
