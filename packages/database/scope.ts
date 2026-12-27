import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';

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
  return tx.execute(sql`select set_config('accthub.tenant',${tenant},true)`);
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
