import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import postgres from 'postgres';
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
    ACCT_FRAME_LOAD: process.argv.includes('--frame-load') ? '1' : '0',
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
  // 仅在本次新建的临时库中反转同表触发器排序，验证业务不依赖对象名称。
  if (process.argv.includes('--reverse-triggers')) {
    const admin = postgres(env.ACCT_TEST_URL, { max: 1 });
    try {
      await admin`DO $$ DECLARE t record; BEGIN
        FOR t IN SELECT * FROM (
          SELECT tgrelid::regclass AS tbl, tgname, row_number() OVER (PARTITION BY tgrelid ORDER BY tgname::text COLLATE "C" DESC) AS pos,
            count(*) OVER (PARTITION BY tgrelid) AS total
          FROM pg_trigger JOIN pg_class ON pg_class.oid=tgrelid
          WHERE relnamespace='public'::regnamespace AND NOT tgisinternal AND tgenabled<>'D'
        ) AS ranked WHERE total>1 LOOP
          EXECUTE format('ALTER TRIGGER %I ON %s RENAME TO %I',t.tgname,t.tbl,'reversed_'||lpad(t.pos::text,6,'0'));
        END LOOP;
      END $$`;
    } finally {
      await admin.end();
    }
  }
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
