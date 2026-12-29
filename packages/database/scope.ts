import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';

const visits = new AsyncLocalStorage<{ id: string; source: string }>();
export function withVisit<T>(id: string, work: () => T, channel = 'direct') {
  validate(id);
  const source = ['search', 'social', 'campaign', 'referral'].includes(channel) ? channel : 'direct';
  return visits.run({ id, source }, work);
}
const context = new AsyncLocalStorage<string>();

function validate(tenant: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(tenant)) throw new Error('需要有效的店铺标识');
}

export function withTenant<T>(tenant: string, work: () => T) {
  validate(tenant);
  return context.run(tenant, work);
}

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
function bind(tx: Transaction, tenant: string) {
  const visit = visits.getStore();
  return tx.execute(
    visit
      ? sql`select set_config('accthub.tenant',${tenant},true),set_config('accthub.visit',${visit.id},true),set_config('accthub.visit_source',${visit.source},true)`
      : sql`select set_config('accthub.tenant',${tenant},true)`
  );
}

// 分销入口先在事务中按密钥找到店铺，再将余下操作限定在该店。
export function bindAgentTenant(tx: Transaction, tenant: string) {
  validate(tenant);
  return bind(tx, tenant);
}

// 在事务开始后绑定，提交、异常回滚时自动清除。外部渠道调用不持有连接或事务。
function scoped(db: Db, scope: () => string) {
  const transaction: Db['transaction'] = (work, options) => {
    const tenant = scope();
    return db.transaction(async (tx) => {
      await bind(tx, tenant);
      return work(tx);
    }, options);
  };
  // 领域层只使用 execute 和 transaction。拒绝未经绑定的其他入口。
  return new Proxy(db, {
    get(_target, key) {
      if (key === 'transaction') return transaction;
      if (key === 'execute')
        return (query: Parameters<Db['execute']>[0]) => transaction(async (tx) => tx.execute(query));
      throw new Error('数据库操作缺少租户边界');
    },
  });
}

export function tenantDatabase(db: Db) {
  return scoped(db, () => {
    const tenant = context.getStore();
    if (!tenant) throw new Error('未绑定店铺');
    return tenant;
  });
}

export function platformDatabase(db: Db) {
  return scoped(db, () => 'system');
}

// 供货方只能来自分店已经签署的授权。事务失败时由保存点自动撤回绑定。
export async function atSupplier<T>(
  db: Db,
  tenant: string,
  grant: { sku: string; agent: string; source: string; parent: string },
  work: (db: Db) => Promise<T>
) {
  return db.transaction(async (tx) => {
    const { sku, parent, agent, source } = grant;
    const [scope] = await tx.execute<{ scope: string }>(
      sql`select current_setting('accthub.tenant',true) as scope from consignment_offers where tenant=${tenant} and sku=${sku} and parent=${parent} and agent=${agent} and source=${source}`
    );
    if (!scope || (scope.scope && scope.scope !== tenant && scope.scope !== 'system'))
      throw new Error('缺少供货授权');
    if (scope.scope) await bindAgentTenant(tx, parent);
    const value = await work(tx);
    if (scope.scope) await bind(tx, scope.scope);
    return value;
  });
}
