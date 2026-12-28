import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { temporaryDatabase } from './temporary-postgres.ts';

if (process.argv.includes('--db-only') && process.argv.includes('--browser-only'))
  throw new Error('请选择一个测试范围');
const { password, port, close } = await temporaryDatabase();
try {
  // 测试从空渠道配置开始，避免开发机的真实网关参与回归。
  const isolated = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(?:ASSET_FILES_DIR$|STORE_|ACCT_|DATABASE_URL$|USDT_|PAYOUT_|COINGECKO_|EPAY_|ALIPAY_|STRIPE_|STATEMENT_|OIDC_|UPSTREAM_|MAIL_|RESEND_|SITE_HOSTS$|LOCALE_AI$|FX_)/i.test(
          key
        )
    )
  );
  const env = {
    ...isolated,
    STORE_RUNTIME_PASSWORD: randomBytes(32).toString('hex'),
    STORE_CARD_KEYS: JSON.stringify({
      1: randomBytes(32).toString('hex'),
      2: randomBytes(32).toString('hex'),
    }),
    STORE_CARD_KEYS_FILE: '',
    STORE_MFA_KEYS: JSON.stringify({
      1: randomBytes(32).toString('hex'),
      2: randomBytes(32).toString('hex'),
    }),
    STORE_MAIL_KEYS: JSON.stringify({
      1: randomBytes(32).toString('hex'),
      2: randomBytes(32).toString('hex'),
    }),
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
  const classic = process.argv.includes('--classic-install');
  if (!classic && !process.argv.includes('--browser-only'))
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
    execFileSync(process.execPath, [classic ? 'scripts/classic-install.ts' : 'scripts/store-browser.ts'], {
      stdio: 'inherit',
      env,
    });
} finally {
  close();
}
