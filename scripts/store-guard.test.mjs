// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 待解析的示例源码必须保留原始模板插槽。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { sqlGuard } from './store-guard-sql.mjs';

const writers = {
  ledger_entries: ['ledger'],
  ledger_balances: [],
  jobs: ['jobs'],
  mail_outbox: ['keys'],
  account_factors: ['keys'],
};
const readers = { ledger_entries: ['finance'] };
function scan(body, owner = 'other', file = 'example.ts') {
  const source = ts.createSourceFile(
    file,
    `import {sql} from 'drizzle-orm';\n${body}`,
    ts.ScriptTarget.Latest
  );
  assert.equal(source.parseDiagnostics.length, 0, '测试片段必须是合法 TypeScript');
  const check = sqlGuard(source, owner, writers, readers);
  function visit(node) {
    check(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
}
test('兼容模板分支、值列表和独立 SQL 片段', () => {
  scan('db.execute(scope ? sql`select * from ledger_entries` : sql`select ${amount}`)', 'finance');
  scan(
    'db.execute(sql`${mfa ? sql`UPDATE account_factors` : sql`UPDATE mail_outbox`} r SET sealed=v.body FROM (VALUES ${sql.join(values,sql`,`)}) v(id,body)`)',
    'keys'
  );
  scan(
    'const guard=sql`from lease where j.tenant=lease.tenant`; db.execute(sql`${lockedLease(job)} update jobs j set status=${status} ${guard}`)',
    'jobs'
  );
  scan(
    'const queries={first:sql`select * from ledger_entries`}; db.execute(sql`select * from (${queries[channel]}) t where t.tenant=${tenant}`)',
    'finance'
  );
  scan(
    'db.execute(sql`insert into ledger_entries values (${tenant},${event}) on conflict do update set event=excluded.event`)',
    'ledger'
  );
});
test('值、注释、列别名和行锁不产生虚假表访问', () => {
  scan(
    'db.execute(sql`select ${"delete from jobs"}, extract(epoch from ${date}), a as "from" from offers where x is not distinct from ${input} for update skip locked`)'
  );
  scan(
    "db.execute(sql`select 'from jobs', $$update jobs$$, 'it''s from ledger_entries' -- delete from jobs\n from accounts /* join jobs */ for no key update`)"
  );
  scan('db.execute(sql`select * from a join b using(id,name) for update of b`)');
});
test('数据库代理可透传调用方的查询参数，透传范围不扩展到业务层或拼接表达式', () => {
  const wrapper = "(query: Parameters<Db['execute']>[0]) => transaction(async tx => tx.execute(query))";
  scan(wrapper, 'packages/database', 'packages/database/scope.ts');
  assert.throws(() => scan(wrapper, 'packages/database'), /execute 必须/);
  assert.throws(() => scan(wrapper), /execute 必须/);
  assert.throws(
    () =>
      scan(
        wrapper.replace('execute(query)', "execute(query+'suffix')"),
        'packages/database',
        'packages/database/scope.ts'
      ),
    /execute 必须/
  );
  assert.throws(
    () => scan(`${wrapper};db.execute(query)`, 'packages/database', 'packages/database/scope.ts'),
    /execute 必须/
  );
});
test('每个模板分支独立检查表归属，包括注释、限定名、CTE 和内层查询', () => {
  for (const text of [
    'update /* 说明 */ only "public" . "ledger_entries" set amount=0',
    'with c as (delete from ledger_entries returning *) select * from c',
    'truncate table accounts, public.ledger_entries',
    'merge into public.ledger_entries using a on true when matched then delete',
    '${ok ? sql`update offers` : sql`update ledger_entries`} set amount=${amount}',
  ]) {
    assert.throws(
      () => scan(`db.execute(sql\`${text}\`)`, 'finance'),
      /跨域写入违规.*ledger_entries.*example.ts 2/
    );
  }
  for (const text of [
    'select * from offers, public.jobs',
    'delete from offers using jobs where false',
    'select * from (jobs j join users u on true)',
    'select * from (${sql`select * from jobs`}) t',
    'select 1 ${flag ? sql`FROM jobs` : sql`FROM offers`}',
  ])
    assert.throws(() => scan(`db.execute(sql\`${text}\`)`), /跨域读取违规.*jobs/);
});
test('无法静态识别表名、标签或执行参数时报告具体位置', () => {
  for (const text of [
    'select * from /* 说明 */ ${table}',
    'select * from public.${table}',
    'select * from ledger_${part}',
    'up${fragment} ledger_entries set cents=1',
    'update "${name}" set a=1',
    'insert into only ${target} values(1)',
    'delete ${fragment}',
    'select * from a join ${table} on true',
    'truncate table foo, ${other}',
    "select set_config('accthub.tenant',${tenant},true)",
    "set local accthub.tenant='system'",
    'reset all',
  ])
    assert.throws(() => scan(`db.execute(sql\`${text}\`)`), /业务 SQL .*example.ts 2/);
  for (const body of [
    'db.execute(text)',
    'db.execute(ok ? sql`select 1` : text)',
    'const alias=sql',
    'const raw=sql.raw',
    'sql["identifier"](name)',
    'import {sql as query} from "drizzle-orm";',
    'orm.sql`select 1`',
  ])
    assert.throws(() => scan(body), /example.ts 2/);
});
