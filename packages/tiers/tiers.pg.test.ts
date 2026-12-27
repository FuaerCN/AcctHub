import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installTiers } from '../../apps/api/tiers.ts';
import { inspect } from '../finance/reconcile.ts';
import { reports } from '../finance/reports.ts';
import { balance, post } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { configure, overview, upgrade } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
async function fixture() {
  const tenant = randomUUID(),
    admin = { tenant, buyer: randomUUID() },
    member = { tenant, buyer: randomUUID() },
    parent = randomUUID(),
    ancestor = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,password_hash,role) VALUES
 (${tenant},${admin.buyer},'admin@test.dev','测试','admin'),(${tenant},${member.buyer},'buyer@test.dev','测试','member'),
 (${tenant},${parent},'parent@test.dev','测试','agent'),(${tenant},${ancestor},'ancestor@test.dev','测试','agent')`);
  await db.execute(sql`INSERT INTO agent_relations(tenant,buyer,parent,bps) VALUES
 (${tenant},${member.buyer},${parent},100),(${tenant},${parent},${ancestor},100)`);
  const config = { level: 1, version: 0, cents: '501', bps: 2500, enabled: true, discountBps: 1000 };
  const cmd = {
    level: 1,
    version: 1,
    expectedCents: '501',
    confirmed: true as const,
    requestId: randomUUID(),
  };
  return { tenant, admin, member, parent, ancestor, config, cmd, wallet: `wallet:${member.buyer}` };
}
it('配置默认关闭且限管理员，确认、版本、余额与价格不符均不扣款', async () => {
  const { admin, member, config, cmd, wallet, tenant } = await fixture();
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.set('actor', { ...member, role: 'member' });
    await next();
  });
  installTiers(app, db);
  const send = (path: string, input: object) =>
    app.request(`/api/tiers/${path}`, { method: 'POST', body: JSON.stringify(input) });
  expect((await send('config', config)).status).toBe(403);
  expect((await send('upgrade', cmd)).status).toBe(409);
  expect((await send('upgrade', { ...cmd, confirmed: false })).status).toBe(400);
  const saves = await Promise.allSettled([configure(db, admin, config), configure(db, admin, config)]);
  expect(saves.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await (await send('upgrade', cmd)).json()).toEqual({ code: 'INSUFFICIENT' });
  await post(db, tenant, 'fund', 'cash', wallet, 1000n);
  expect((await send('upgrade', { ...cmd, expectedCents: '1' })).status).toBe(409);
  await configure(db, admin, { ...config, enabled: false, version: 1 });
  expect((await send('upgrade', cmd)).status).toBe(409);
  expect(await balance(db, tenant, wallet)).toBe(1000n);
  expect(await overview(db, member)).toMatchObject({ level: 0, history: [], levels: [] });
});
it('同号重放、异号竞争均不重复收费，只奖励直属代理，升级权益不因改价丢失', async () => {
  const { admin, member, config, cmd, wallet, tenant, parent, ancestor } = await fixture();
  await configure(db, admin, config);
  await post(db, tenant, 'fund', 'cash', wallet, 2000n);
  await Promise.all(Array.from({ length: 4 }, () => upgrade(db, member, cmd)));
  expect(await balance(db, tenant, wallet)).toBe(1499n);
  expect(await balance(db, tenant, `wallet:${parent}`)).toBe(125n);
  expect(await balance(db, tenant, `wallet:${ancestor}`)).toBe(0n);
  expect(await overview(db, member)).toMatchObject({ level: 1, discount: 1000 });
  await configure(db, admin, { ...config, level: 2, discountBps: 2000 });
  const attempts = await Promise.allSettled(
    Array.from({ length: 4 }, () => upgrade(db, member, { ...cmd, level: 2, requestId: randomUUID() }))
  );
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  await configure(db, admin, { ...config, level: 2, version: 1, discountBps: 300 });
  await upgrade(db, member, cmd);
  expect(await balance(db, tenant, wallet)).toBe(998n);
  expect(await balance(db, tenant, `wallet:${parent}`)).toBe(250n);
  const [r] = await db.execute(sql`SELECT resale_price(${tenant},${member.buyer},1000,500)::text AS price`);
  expect(r.price).toBe('900');
  expect((await inspect(db, tenant)).count).toBe(0);
  const day = (delta: number) => new Date(Date.now() + 86400000 * delta).toISOString().slice(0, 10);
  expect((await reports(db, tenant, { from: day(-1), to: day(1) })).total).toMatchObject({
    tierIncome: '1002',
    sales: '0',
    profit: '752',
    commission: '250',
  });
  await post(db, tenant, `tier_fee:${randomUUID()}`, 'cash', 'tier_income', 1n);
  expect((await inspect(db, tenant)).count).toBe(1);
});
it('已有代理不补扣，暂停交易和低于人工让利的升级不能扣款', async () => {
  const { admin, member, config, cmd, wallet, tenant } = await fixture();
  await db.execute(sql`UPDATE accounts SET role='agent' WHERE tenant=${tenant} AND buyer=${member.buyer}`);
  await post(db, tenant, 'fund', 'cash', wallet, 1000n);
  await configure(db, admin, config);
  await expect(upgrade(db, member, cmd)).rejects.toThrow('STALE');
  await configure(db, admin, { ...config, level: 2, discountBps: 1500 });
  const next = { ...cmd, level: 2 };
  await db.execute(sql`UPDATE tenants SET paused=true WHERE tenant=${tenant}`);
  await expect(upgrade(db, member, next)).rejects.toMatchObject({
    cause: { constraint_name: 'trading_paused' },
  });
  await db.execute(sql`UPDATE tenants SET paused=false WHERE tenant=${tenant}`);
  await db.execute(
    sql`INSERT INTO reseller_rates(tenant,buyer,version,actor,bps) VALUES(${tenant},${member.buyer},1,${admin.buyer},1700)`
  );
  await expect(upgrade(db, member, next)).rejects.toThrow('UNAVAILABLE');
  expect(await balance(db, tenant, wallet)).toBe(1000n);
  expect(await overview(db, member)).toMatchObject({ level: 1, discount: 1700, history: [] });
});
