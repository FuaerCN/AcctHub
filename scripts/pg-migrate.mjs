import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import postgres from 'postgres';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const db = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => undefined });
const path = new URL('../packages/database/', import.meta.url);
const entries = readdirSync(path);
const files = entries.filter((x) => /^\d{3}-[a-z-]+\.sql$/.test(x)).sort();
if (!files.length || entries.some((name) => /\.sql$/i.test(name) && !files.includes(name)))
  throw new Error('数据库迁移清单为空或存在命名异常');
try {
  await db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(900615101)`;
    await tx`create table if not exists schema_versions (name text primary key,digest text not null,applied_at timestamptz not null default clock_timestamp())`;
    const previous = await tx`select name,digest from schema_versions order by name`;
    if (previous.length > files.length) throw new Error('禁止降级覆盖数据库');
    for (const [i, name] of files.entries()) {
      if (Number(name.slice(0, 3)) !== i + 1) throw new Error(`迁移序号不连续 ${name}`);
      const source = readFileSync(new URL(name, path), 'utf8').replaceAll('\r\n', '\n');
      if (!source.trim()) throw new Error(`迁移为空 ${name}`);
      const digest = createHash('sha256').update(source).digest('hex');
      if (previous[i]) {
        if (previous[i].name !== name || previous[i].digest !== digest)
          throw new Error(`已执行迁移发生变更 ${name}`);
        continue;
      }
      // 仅执行仓库内按序编号的完整迁移文件，禁止外部传入文件路径和 SQL。
      await tx.unsafe(source);
      await tx`insert into schema_versions(name,digest) values (${name},${digest})`;
    }
    if (process.env.STORE_RUNTIME_PASSWORD) {
      if (!/^[a-fA-F0-9]{48,128}$/.test(process.env.STORE_RUNTIME_PASSWORD))
        throw new Error('运行口令需为 48 至 128 位十六进制字符串');
      await tx`select set_config('accthub.runtime_password',${process.env.STORE_RUNTIME_PASSWORD},true)`;
      await tx`do $$ begin execute format('ALTER ROLE accthub_runtime PASSWORD %L',current_setting('accthub.runtime_password')); end $$`;
    }
    console.info(`迁移核对完成，共 ${files.length} 项，新增 ${files.length - previous.length} 项`);
  });
} finally {
  await db.end();
}
