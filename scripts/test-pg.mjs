import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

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
  '-v',
  `${resolve('packages/database')}:/docker-entrypoint-initdb.d:ro`,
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
  const env = { ...process.env, ACCT_TEST_URL: `postgres://postgres:${password}@127.0.0.1:${port}/postgres` };
  execFileSync(
    process.execPath,
    ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.pg.config.ts'],
    {
      stdio: 'inherit',
      env,
    }
  );
  execFileSync(process.execPath, ['scripts/store-browser.ts'], { stdio: 'inherit', env });
} finally {
  run('rm', '-f', id);
}
