import { createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { sql } from 'drizzle-orm';
import { hash } from '../../packages/identity/index.ts';
import { activeKeys } from '../../packages/store/keyring.ts';
import { ensure, query, reseal, schema, tables } from './model.mjs';

const keyTag = (transport, key) => createHmac('sha256', transport).update(key).digest('hex');
const line = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

export async function* dump(tx, { tenant, keys, transport }, stats) {
  yield line({
    tenant,
    version: await schema(tx),
    keyTags: [...keys.values()].map((key) => keyTag(transport, key)),
  });
  for (const name of tables) {
    yield line(name);
    await tx.execute(sql`declare portability no scroll cursor for ${query(name, tenant)}`);
    for (;;) {
      const rows = await tx.execute(sql`fetch forward 128 from portability`);
      if (!rows.length) break;
      for (const { doc } of rows) {
        yield Buffer.from(`${reseal(name, doc, keys, transport)}\n`);
        stats.rows++;
      }
    }
    await tx.execute(sql`close portability`);
  }
  yield line(stats.rows);
}

export async function requireEmpty(tx) {
  const names = await tx.execute(sql`select relname from pg_class where relnamespace='public'::regnamespace
  and relkind in ('r','p') and relname<>'schema_versions' order by relname`);
  ensure(names.length >= tables.length, '目标尚未完成迁移');
  const all = names.map(({ relname }) => sql.identifier(relname));
  await tx.execute(sql`lock table ${sql.join(all, sql`,`)} in access exclusive mode`);
  for (const name of all) {
    const [found] = await tx.execute(sql`select 1 from ${name} limit 1`);
    ensure(!found, '只允许导入全新空库');
  }
}

async function restoreTable(tx, name, iterator, config) {
  const { tenant, keys, transport, version, admin, password } = config;
  const target = sql.identifier(name);
  const columns = await tx.execute(sql`select attname,attidentity from pg_attribute
   where attrelid=${name}::regclass and attnum>0 and not attisdropped and attgenerated='' order by attnum`);
  const fieldList = sql.join(
    columns.map((c) => sql.identifier(c.attname)),
    sql`,`
  );
  // 防止历史订单二次发货、扣款、过账或重写时间戳。外键、唯一约束与检查约束保持生效。
  await tx.execute(sql`alter table ${target} disable trigger user`);
  let count = 0;
  let rows = [];
  async function save() {
    if (!rows.length) return;
    const inserted = await tx.execute(sql`insert into ${target} (${fieldList}) overriding system value
   select ${fieldList} from jsonb_populate_recordset(null::${target},${`[${rows.join(',')}]`}::jsonb)
   where tenant=${tenant} returning 1`);
    ensure(inserted.length === rows.length, '归档包含非本店数据');
    count += inserted.length;
    rows = [];
  }
  for (;;) {
    const next = await iterator.next();
    ensure(!next.done, '归档意外截断');
    if (!next.value.startsWith('{')) {
      await save();
      for (const c of columns)
        if (c.attidentity) {
          await tx.execute(sql`select setval(pg_get_serial_sequence(${name},${c.attname}),max(${sql.identifier(c.attname)})::bigint)
         from ${target} having count(*)>0`);
        }
      // 同一购物车的首行可能在后续批次。全表写入后先完成自引用检查，再恢复触发器。
      if (name === 'checkouts')
        await tx.execute(sql`set constraints checkouts_tenant_buyer_cart_head_fkey immediate`);
      await tx.execute(sql`alter table ${target} enable trigger user`);
      return { count, next: JSON.parse(next.value) };
    }
    const doc = reseal(name, next.value, keys, transport, version);
    if (name === 'accounts') {
      const a = JSON.parse(doc);
      a.password_hash = ['guest', 'receipt'].includes(a.password_hash) ? a.password_hash : 'reset-required';
      if (a.role === 'admin' && !a.suspended && a.email === admin) a.password_hash = password;
      rows.push(JSON.stringify(a));
    } else rows.push(doc);
    if (rows.length === 128) await save();
  }
}

export async function restore(tx, path, pgBytes, config) {
  const lines = createInterface({ input: createReadStream(path, { end: pgBytes - 1 }), crlfDelay: Infinity });
  try {
    const iterator = lines[Symbol.asyncIterator]();
    const header = JSON.parse((await iterator.next()).value);
    ensure(header.tenant === config.tenant && header.version === (await schema(tx)), '店铺或迁移版本不匹配');
    const version = Math.max(...config.keys.keys());
    ensure(
      ![...config.keys.values()].some((key) => header.keyTags.includes(keyTag(config.transport, key))),
      '目标库必须更换业务密钥'
    );
    const password = await hash(config.password);
    let position = JSON.parse((await iterator.next()).value);
    let count = 0;
    for (const name of tables) {
      ensure(position === name, '表标记错误');
      const result = await restoreTable(tx, name, iterator, { ...config, version, password });
      position = result.next;
      count += result.count;
    }
    ensure(count === position && (await iterator.next()).done, '归档记录总数错误');
    const [admin] = await tx.execute(sql`select 1 from accounts where tenant=${config.tenant} and role='admin'
      and not suspended and email=${config.admin} and password_hash=${password}`);
    ensure(admin, '目标管理员须为原店有效管理员');
    await activeKeys(tx, config.tenant, config.keys);
    return count;
  } finally {
    lines.close();
  }
}
