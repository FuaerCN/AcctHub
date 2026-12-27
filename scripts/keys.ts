import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { keyStatus, rotateData, verifyDataKeys } from '../packages/keys/index.ts';
import { rotate, status, verifyKeyRing } from '../packages/store/keyring.ts';

const command = z
  .union([
    z.tuple([z.literal('check')]),
    z.tuple([z.literal('status')]),
    z.tuple([z.literal('status'), z.uuid()]),
    z.tuple([
      z.literal('rotate'),
      z.enum(['card', 'mfa', 'mail']),
      z.uuid(),
      z.uuid(),
      z.coerce.number().int().min(1).max(999999999),
    ]),
  ])
  .safeParse(process.argv.slice(2));
if (!command.success || !process.env.DATABASE_URL) {
  throw new Error(
    '请配置 DATABASE_URL 并指定 check、status [租户 UUID] 或 rotate card|mfa|mail 租户UUID 管理员UUID 目标版本'
  );
}
const client = postgres(process.env.DATABASE_URL, {
  max: 1,
  connect_timeout: 5,
  connection: { 'accthub.tenant': 'system', statement_timeout: 30000 },
});
const db = drizzle(client);
try {
  const args = command.data;
  await verifyKeyRing(db);
  await verifyDataKeys(db, 'mfa');
  await verifyDataKeys(db, 'mail');
  if (args[0] === 'check') console.info('持久数据密钥校验通过');
  else if (args[0] === 'status') {
    const tenant = args[1] ?? null;
    const tenants = await db.execute<{ tenant: string }>(sql`SELECT tenant FROM tenants
 WHERE ${tenant}::uuid IS NULL OR tenant=${tenant} ORDER BY tenant`);
    if (tenant && !tenants.length) throw new Error();
    for (const row of tenants) {
      const id = row.tenant;
      const card = await status(db, id),
        mfa = await keyStatus(db, 'mfa', id),
        mail = await keyStatus(db, 'mail', id);
      console.log(JSON.stringify({ tenant: id, card, mfa, mail }));
    }
  } else {
    const [, scope, tenant, actor, next] = args;
    let state = scope === 'card' ? await status(db, tenant) : await keyStatus(db, scope, tenant);
    if (!state.version || next < state.version) throw new Error();
    do {
      const previous = state;
      state = await db.transaction(async (tx) => {
        const [admin] = await tx.execute(
          sql`SELECT FROM accounts WHERE tenant=${tenant} AND buyer=${actor} AND role='admin' AND NOT suspended FOR SHARE`
        );
        if (!admin) throw new Error();
        return scope === 'card'
          ? rotate(tx, tenant, actor, previous.version, next)
          : rotateData(tx, scope, tenant, actor, previous.version, next);
      });
      if (
        state.remaining !== '0' &&
        previous.version === state.version &&
        previous.remaining === state.remaining
      ) {
        console.warn('仍有未转换记录，请在占用结束后按原参数续跑');
        process.exitCode = 2;
        break;
      }
    } while (state.remaining !== '0');
    console.log(JSON.stringify({ tenant, scope, ...state }));
  }
} catch {
  console.error('密钥操作未完成，请核对密钥版本、租户、管理员、数据库迁移和剩余批次');
  process.exitCode = 1;
} finally {
  await client.end();
}
