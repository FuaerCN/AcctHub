import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

import { setTimeout as wait } from 'node:timers/promises';

if (process.argv.includes('--db-only') && process.argv.includes('--browser-only'))
  throw new Error('请选择一个测试范围');
const password = randomBytes(24).toString('hex');
const run = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const id = run(
  'run',
  '--rm',
  '-d',
  '--tmpfs',
  '/var/lib/postgresql/data',
  '-p',
  '127.0.0.1::5432',
  '-e',
  `POSTGRES_PASSWORD=${password}`,

  'postgres:16-alpine'
);
try {
  const port = run('port', id, '5432/tcp').split(':').at(-1);
  let ready = false;
  for (let i = 0; i < 60; i++) {
    await wait(500);
    try {
      run('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      ready = true;
      break;
    } catch {
      /* 等待初始化 */
    }
  }
  if (!ready) throw new Error('临时数据库启动失败');
  const env = {
    ...process.env,
    STORE_RUNTIME_PASSWORD: randomBytes(32).toString('hex'),
    STORE_CARD_KEY: randomBytes(32).toString('hex'),
    ACCT_TEST_URL: `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
  };
  if (
    process.platform === 'win32' &&
    process.env.LOCALAPPDATA &&
    process.env.PLAYWRIGHT_BROWSERS_PATH &&
    process.env.PLAYWRIGHT_BROWSERS_PATH !== '0' &&
    !existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH) &&
    existsSync(`${process.env.LOCALAPPDATA}/ms-playwright`)
  ) {
    Object.assign(env, { PLAYWRIGHT_BROWSERS_PATH: `${process.env.LOCALAPPDATA}/ms-playwright` });
  }
  for (let i = 0; i < 2; i++)
    execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
      stdio: 'inherit',
      env: { ...env, DATABASE_URL: env.ACCT_TEST_URL },
    });
  if (!process.argv.includes('--browser-only'))
    execFileSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.pg.config.ts'],
      {
        stdio: 'inherit',
        env,
      }
    );
  env.ACCT_TEST_URL = `postgres://accthub_runtime:${env.STORE_RUNTIME_PASSWORD}@127.0.0.1:${port}/postgres`;
  if (!process.argv.includes('--db-only'))
    execFileSync(process.execPath, ['scripts/store-browser.ts'], { stdio: 'inherit', env });
} finally {
  run('rm', '-f', id);
}
