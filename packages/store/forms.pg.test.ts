import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { formDefinition } from '../contracts/forms.ts';
import { post } from '../ledger/index.ts';
import { cancelCheckout, openCheckout } from './checkout.ts';
import { orderAnswers, purgeForms, setForm } from './forms.ts';
import { buy, finish } from './index.ts';
import { rotate, verifyKeyRing } from './keyring.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要临时数据库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 3 }),
  db = drizzle(client);
afterAll(() => client.end());
const config = formDefinition.parse({
  revision: 0,
  days: 3,
  fields: [
    { label: '接收邮箱', kind: 'email', required: true, limit: 80, options: [] },
    { label: '平台', kind: 'multi', required: true, limit: 80, options: ['PC', 'Mac'] },
    { label: '已阅读', kind: 'confirm', required: true, limit: 80, options: [] },
  ],
});
async function prepare() {
  const tenant = randomUUID(),
    sku = randomUUID(),
    buyer = randomUUID(),
    admin = { tenant, buyer: randomUUID(), role: 'admin' as const };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values
    (${tenant},${admin.buyer},'staff@example.org','-','admin'),(${tenant},${buyer},'buyer@example.org','-','member')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'授权',500,0,2)`;
  await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 1000n);
  await setForm(db, admin, sku, config);
  const input = { sku, requestId: randomUUID(), expectedCents: '500' };
  const form = { revision: 1, values: ['test@example.org', ['PC'], 'yes'] };
  return { tenant, sku, admin, actor: { tenant, buyer }, input, form };
}
it('必填表单锁定预留时的版本，密钥退役后可核对，敏感读取审计与撤销清理', async () => {
  const { tenant, sku, admin, actor, input, form } = await prepare();
  await expect(buy(db, actor, input)).rejects.toThrow('STALE');
  await expect(
    openCheckout(db, actor, { ...input, form: { ...form, values: ['bad', ['PC'], 'yes'] } })
  ).rejects.toThrow('INVALID');
  await openCheckout(db, actor, { ...input, form });
  const [row] = await client`select sealed,key_version from purchase_answers where tenant=${tenant}`;
  expect(row.sealed).not.toContain('test@example.org');
  await expect(setForm(db, admin, sku, config)).rejects.toThrow('STALE');
  await setForm(db, admin, sku, { ...config, revision: 1, fields: [] });
  await expect(
    buy(db, actor, { ...input, form: { revision: 1, values: ['other@example.org', ['PC'], 'yes'] } })
  ).rejects.toThrow('REQUEST_CHANGED');
  const paid = await buy(db, actor, input);
  expect((await buy(db, actor, input)).id).toBe(paid.id);
  expect((await orderAnswers(db, admin, paid.id, false))?.items.map((x) => x.value)).toEqual([
    null,
    null,
    null,
  ]);
  await expect(orderAnswers(db, actor, paid.id, true)).rejects.toThrow('FORBIDDEN');
  expect(await orderAnswers(db, { ...admin, tenant: randomUUID() }, paid.id, true)).toBeNull();
  expect(await rotate(db, tenant, admin.buyer, 1, 2)).toEqual({ version: 2, remaining: '0' });
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local role accthub_runtime`);
    await tx.execute(sql`select set_config('accthub.tenant',${tenant},true)`);
    await verifyKeyRing(tx);
  });
  const [next] = await client`select key_version,sealed from purchase_answers where tenant=${tenant}`;
  expect(next.key_version).toBe(2);
  expect(next.sealed).not.toBe(row.sealed);
  expect((await orderAnswers(db, admin, paid.id, true))?.items.map((x) => x.value)).toEqual(form.values);
  const logs =
    await client`select revealed from purchase_answer_reads where tenant=${tenant} and order_id=${paid.id} order by accessed_at`;
  expect(logs.map((entry) => entry.revealed)).toEqual([false, true]);
  await finish(db, actor, paid.id, 'refunded');
  expect(await orderAnswers(db, admin, paid.id, true)).toBeNull();
  await purgeForms(db);
  expect(await client`select request_id from purchase_answers where tenant=${tenant}`).toHaveLength(0);
});
it('购物表单拒绝重复选项和口令字段，取消预留与到期时删除答案', async () => {
  const { tenant, admin, actor, input, form } = await prepare();
  expect(
    formDefinition.safeParse({ ...config, fields: [{ ...config.fields[0], label: '登录密码' }] }).success
  ).toBe(false);
  await expect(
    buy(db, actor, { ...input, form: { revision: 1, values: ['a@test.org', ['PC', 'PC'], 'yes'] } })
  ).rejects.toThrow('INVALID');
  await openCheckout(db, actor, { ...input, form });
  await cancelCheckout(db, actor, input.requestId);
  await purgeForms(db);
  expect(await client`select request_id from purchase_answers where tenant=${tenant}`).toHaveLength(0);
  const order = await buy(db, actor, { ...input, requestId: randomUUID(), form });
  await client`update purchase_answers set expires_at=now()-interval '1 second' where tenant=${tenant}`;
  expect(await orderAnswers(db, admin, order.id, true)).toBeNull();
  await purgeForms(db);
  expect(await client`select request_id from purchase_answers where tenant=${tenant}`).toHaveLength(0);
});
