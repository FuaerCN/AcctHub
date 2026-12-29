import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { atSupplier, platformDatabase, tenantDatabase, withTenant } from './scope.ts';

const url = process.env.ACCT_TEST_URL;
if (!url || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('缺少本地隔离数据库');
const target = new URL(url);
target.username = 'accthub_runtime';
target.password = process.env.STORE_RUNTIME_PASSWORD;
// 强制所有并发参与者复用同一个后端连接。
const connection = postgres(target.href, { max: 1 });
const root = drizzle(connection),
  db = tenantDatabase(root),
  platform = platformDatabase(root);
const a = randomUUID(),
  b = randomUUID();
beforeAll(async () => {
  await platform.transaction(async (tx) => {
    for (const tenant of [a, b]) {
      await tx.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
      await tx.execute(sql`insert into ledger_entries(tenant,event,debit,credit,cents)
        values(${tenant},'seed','cash','equity',100)`);
    }
  });
});
beforeAll(async () => {
  const agent = randomUUID(),
    admin = randomUUID();

  await platform.transaction(async (tx) => {
    await tx.execute(sql`insert into accounts(tenant,buyer,email,role,password_hash) values
      (${a},${agent},'agent@example.org','agent','fixture'),(${b},${admin},'admin@example.org','admin','fixture')`);
    await tx.execute(
      sql`insert into branches(parent,agent,branch,administrator) values(${a},${agent},${b},${admin})`
    );
  });
});
afterAll(() => connection.end());

it('运行角色无上下文时拒绝租户数据，新增租户表必须启用策略', async () => {
  const [status] = await connection`select current_user as role, count(*)::int as total,
    coalesce(array_agg(c.relname::text order by c.relname) filter(where not row_security_active(c.oid)), '{}') as missing
    from pg_class c
    where c.relnamespace='public'::regnamespace and c.relkind in ('r','p')
      and c.relname not in ('schema_versions','auth_limits','card_key_tags','data_key_tags','custody_releases')`;
  expect(status).toMatchObject({ role: 'accthub_runtime', missing: [] });
  expect(status.total).toBeGreaterThan(50);
  expect(await connection`select * from tenants`).toHaveLength(0);
  expect(() => db.execute(sql`select tenant from tenants`)).toThrow('未绑定店铺');
  expect(() => withTenant('system', () => true)).toThrow();
  await expect(connection`insert into tenants(slug) values(${randomUUID()})`).rejects.toMatchObject({
    code: '42501',
  });
});

it('分店记录仅父店可审计，登录握手仅平台可读', async () => {
  const digest = randomUUID();
  await platform.transaction(async (tx) => {
    await tx.execute(sql`insert into oidc_flows(digest,slug,issuer,client_id,state,nonce)
      values(${digest},${a},'issuer','client',${digest},'nonce')`);
  });
  for (const tenant of [a, b])
    await withTenant(tenant, async () => {
      expect(await db.execute(sql`select parent from branches`)).toHaveLength(tenant === a ? 1 : 0);
      expect(await db.execute(sql`select slug from oidc_flows`)).toHaveLength(0);
    });
  expect(await platform.execute(sql`select slug from oidc_flows where digest=${digest}`)).toHaveLength(1);
});

it('不写租户筛选时仍隔离余额视图与锁函数，交错读写和回滚不污染下一笔', async () => {
  await Promise.all(
    Array.from({ length: 16 }, (_, i) => {
      const [tenant, other] = i % 2 ? [a, b] : [b, a];
      return withTenant(tenant, async () => {
        expect(await db.execute(sql`select tenant from tenants`)).toEqual([{ tenant }]);
        const rows = await db.transaction(async (tx) => {
          const [row] = await tx.execute(sql`select lock_ledger_balance(${other},'cash') as other`);
          expect(row.other).toBeNull();
          expect(
            await tx.execute(sql`update tenants set slug=slug where tenant=${other} returning tenant`)
          ).toHaveLength(0);
          return tx.execute(sql`select distinct tenant from ledger_lines`);
        });
        expect(rows).toEqual([{ tenant }]);
      });
    })
  );
  await expect(
    withTenant(a, () =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`insert into ledger_entries(tenant,event,debit,credit,cents) values(${a},'rollback','cash','equity',10)`
        );
        await tx.execute(
          sql`insert into ledger_entries(tenant,event,debit,credit,cents) values(${b},'wrong','cash','equity',10)`
        );
      })
    )
  ).rejects.toMatchObject({ cause: { code: '42501' } });
  expect(await connection`select tenant from ledger_entries`).toHaveLength(0);
  expect(
    await platform.execute(sql`select tenant from ledger_entries where tenant in (${a},${b})`)
  ).toHaveLength(2);
});

it('资金归属查询仅供账本内部使用，分店切换严格匹配授权四元组', async () => {
  const [access] =
    await connection`select has_function_privilege(current_user,'capital_branch(uuid,uuid,text)','execute') as allowed`;
  expect(access.allowed).toBe(false);
  const [branch] = await platform.execute<{ agent: string }>(
    sql`select agent from branches where parent=${a} and branch=${b}`
  );
  const grant = { sku: randomUUID(), parent: a, source: randomUUID(), agent: branch.agent };
  await platform.transaction(async (tx) => {
    await tx.execute(
      sql`insert into offers(tenant,sku,title,price,cost,available) values(${a},${grant.source},'供货',200,100,1),(${b},${grant.sku},'销售',300,200,1)`
    );
    await tx.execute(
      sql`insert into consignment_offers(tenant,sku,parent,source,agent,cents,max_units) values(${b},${grant.sku},${a},${grant.source},${grant.agent},200,1)`
    );
  });
  await platform.transaction(async (tx) => {
    const shops = async (inner: typeof db) =>
      inner.execute(sql`select tenant from tenants where tenant in (${a},${b})`);
    expect(await atSupplier(tx, b, grant, shops)).toMatchObject([{ tenant: a }]);
    expect(await shops(tx)).toHaveLength(2);
  });
  await withTenant(b, () =>
    db.transaction(async (tx) => {
      const current = async (inner: typeof db) =>
        (await inner.execute(sql`select current_setting('accthub.tenant') as shop`))[0].shop;
      for (const field of Object.keys(grant)) {
        await expect(atSupplier(tx, b, { ...grant, [field]: randomUUID() }, current)).rejects.toThrow(
          '缺少供货授权'
        );
        expect(await current(tx)).toBe(b);
      }
      expect(await atSupplier(tx, b, grant, current)).toBe(a);
      expect(await current(tx)).toBe(b);
      await expect(
        atSupplier(tx, b, grant, async () => {
          throw new Error('取消采购');
        })
      ).rejects.toThrow('取消采购');
      expect(await current(tx)).toBe(b);
    })
  );
});

it('按行分配手续费时任意尾差不重复也不丢失', async () => {
  const [r] = await connection`with shares as (
 select fee,amount,fee_share(fee,101,amount,1) part from generate_series(0,101) fee cross join generate_series(1,101) amount
 ) select count(*)::int errors from (select fee from shares group by fee having sum(part)<>fee or min(part)<0 or max(part)>1) bad`;
  expect(r.errors).toBe(0);
});

it('账本只有一个行级入账投影，运行角色不能直接调用内部投影', async () => {
  const triggers =
    await connection`select p.proname,has_function_privilege(current_user,p.oid,'execute') as callable from pg_trigger t join pg_proc p on p.oid=t.tgfoid where t.tgrelid='ledger_entries'::regclass and not t.tgisinternal and (t.tgtype::int & 7)=5 and t.tgenabled<>'D'`;
  expect([...triggers]).toEqual([{ proname: 'ledger_apply', callable: false }]);
  const [f] =
    await connection`select has_function_privilege(current_user,'project_branch(ledger_entries)','execute') as callable,to_regprocedure('charge_branch()') is null as removed`;
  expect(f).toEqual({ callable: false, removed: true });
});
