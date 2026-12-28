import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { credentials } from '../../packages/identity/index.ts';
import { cardKeys } from '../../packages/store/keyring.ts';
import { confirmInventory, pack, unpack } from '../archive-assets.mjs';
import { decodeFile, encodeFile } from './archive.mjs';
import { assets, checkShop, ensure } from './model.mjs';
import { dump, requireEmpty, restore } from './rows.mjs';

async function run() {
  const [mode, tenant, path, ...extra] = process.argv.slice(2);
  ensure(
    ['export', 'import'].includes(mode) &&
      z.uuid().safeParse(tenant).success &&
      tenant === tenant.toLowerCase() &&
      path &&
      isAbsolute(path) &&
      !extra.length,
    '参数错误'
  );
  const env = process.env;
  ensure(
    env.DATABASE_URL && env.PORTABLE_KEY_FILE && isAbsolute(env.PORTABLE_KEY_FILE),
    '缺少数据库连接或迁移密钥'
  );
  using keys = cardKeys();
  const key = await readFile(env.PORTABLE_KEY_FILE);
  const transport = createHmac('sha256', key).update('AcctHubShop01:records').digest();
  const client = postgres(env.DATABASE_URL, { max: 1, onnotice: () => undefined });
  let dir;
  try {
    ensure(
      key.length === 32 && ![...keys.values()].some((k) => k.equals(key)),
      '请提供专用的 32 字节二进制迁移密钥'
    );
    const config = { keys, tenant, transport };
    const importing = mode === 'import';
    let plain;
    if (importing) {
      config.admin = credentials.shape.email.parse(env.PORTABLE_ADMIN_EMAIL);
      config.password = credentials.shape.password.parse(
        (await readFile(env.PORTABLE_PASSWORD_FILE, 'utf8')).trim()
      );
      dir = await mkdtemp(join(tmpdir(), 'accthub-portable-'));
      plain = join(dir, 'records');
      await decodeFile(path, tenant, key, plain);
    }
    const root = env.ASSET_FILES_DIR;
    const stats = await drizzle(client).transaction(
      async (tx) => {
        await tx.execute(sql`set local lock_timeout='15s'`);
        await tx.execute(sql`set local search_path=pg_catalog,public`);
        await tx.execute(sql`set local row_security=off`);
        await tx.execute(sql`select pg_advisory_xact_lock(900615101)`);
        if (!importing) {
          await checkShop(tx, tenant);
          const totals = { assets: 0, rows: 0 };
          const parts = pack(
            dump(tx, config, totals),
            () => assets(tx, tenant),
            root,
            16 * 1024 ** 3,
            totals
          );
          await encodeFile(path, tenant, key, parts);
          return totals;
        }
        await requireEmpty(tx);
        const data = await unpack(plain, root);
        const rows = await restore(tx, plain, data.pgBytes, config);
        await checkShop(tx, tenant);
        await confirmInventory(() => assets(tx, tenant), data.inventory, root);
        return { assets: data.assets, rows };
      },
      importing
        ? { isolationLevel: 'read committed' }
        : { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
    console.log(
      `单店${importing ? '导入' : '导出'}完成，记录 ${stats.rows}，文件 ${stats.assets}，店铺保持暂停`
    );
  } finally {
    transport.fill(0);
    key.fill(0);
    await client.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

try {
  await run();
} catch (error) {
  // 绝不回显驱动错误、SQL 参数、文件内容或连接串。
  const message =
    error instanceof Error && /^[\u4e00-\u9fff][\u4e00-\u9fff， 、0-9]{1,65}$/.test(error.message)
      ? error.message
      : '请检查参数、归档认证、密钥、数据库版本和目录权限';
  const code = error?.cause?.code ?? error?.code;
  console.error('单店迁移失败', message, /^[A-Z0-9]{5}$/.test(code) ? code : '');
  process.exitCode = 1;
}
