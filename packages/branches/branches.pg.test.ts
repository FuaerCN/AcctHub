import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession, session } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());
afterEach(() => vi.unstubAllEnvs());
function api(token: string, host = 'https://example.test') {
  return (path: string, data?: object) =>
    app.request(`${host}/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
async function setup() {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'owner@example.test', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const email = 'agent@example.test';
  const password = randomUUID();
  const { token } = (await (await api('')('auth/register', { slug, email, password })).json()) as {
    token: string;
  };
  const agent = api(token);
  return { slug, tenant, admin, email, password, token, agent };
}
it('只有代理可开店，并发创建仅一笔且无孤立租户；分店独立密码、账套与访问权限', async () => {
  const { tenant, admin, email, password, token, agent } = await setup();
  const first = { slug: randomUUID(), password: randomUUID(), confirmed: true };
  const second = { ...first, slug: randomUUID() };
  expect((await agent('branches', first)).status).toBe(403);
  expect((await agent('branches')).status).toBe(403);
  expect((await admin('branches', first)).status).toBe(403);
  expect((await admin('agents', { email })).status).toBe(200);
  expect((await agent('branches', { ...first, password })).status).toBe(400);
  expect((await agent('branches', { ...first, confirmed: false })).status).toBe(400);
  const actor = await session(db, token);
  if (!actor) throw new Error('代理未登入');
  await post(db, tenant, 'opening', 'cash', `wallet:${actor.buyer}`, 1000n);
  const responses = await Promise.all([agent('branches', first), agent('branches', second)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const [{ slug }] = await db.execute<{ slug: string }>(
    sql`select slug from tenants where slug in (${first.slug},${second.slug})`
  );
  expect(
    await db.execute(sql`select 1 from tenants where slug in (${first.slug},${second.slug})`)
  ).toHaveLength(1);
  expect(await (await admin('branches')).json()).toMatchObject({ depth: 0, items: [{ slug, email }] });
  expect((await api('')('auth/login', { slug, email, password })).status).toBe(401);
  const login = (await (await api('')('auth/login', { slug, email, password: first.password })).json()) as {
    token: string;
  };
  const child = await session(db, login.token);
  if (!child) throw new Error('分店未登入');
  expect(child.role).toBe('admin');
  expect(child.tenant).not.toBe(tenant);
  expect(await balance(db, child.tenant, `wallet:${child.buyer}`)).toBe(0n);
  expect(await balance(db, tenant, `wallet:${actor.buyer}`)).toBe(1000n);
  expect(await (await api(login.token)('branches')).json()).toMatchObject({ depth: 1, items: [] });
  const other = randomUUID();
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${other},'other@example.test','disabled','agent')`
  );
  const different = api(await issueSession(db, tenant, other));
  expect(await (await different('branches')).json()).toMatchObject({ items: [] });
  expect((await different('branches', { ...first, slug })).status).toBe(409);
  expect(
    await db.execute(
      sql`select 1 from branches where parent=${tenant} and administrator=${child.buyer} and agent=${actor.buyer}`
    )
  ).toHaveLength(1);
});
it('绑定域名只返回可信主站入口，开店尊重交易暂停', async () => {
  const { slug, token, tenant, email, admin } = await setup();
  await admin('agents', { email });
  vi.stubEnv('SITE_HOSTS', JSON.stringify({ 'demo.example.test': slug }));
  vi.stubEnv('STORE_ORIGIN', 'https://demo.example.test');
  const agent = api(token, 'https://demo.example.test');
  const input = { slug: randomUUID(), password: randomUUID(), confirmed: true };
  expect((await agent('branches', input)).status).toBe(409);
  vi.stubEnv('STORE_ORIGIN', 'https://main.example.test');
  expect(await (await agent('branches')).json()).toMatchObject({ origin: 'https://main.example.test' });
  await db.execute(sql`update tenants set paused=true where tenant=${tenant}`);
  expect(await (await agent('branches', input)).json()).toEqual({ code: 'PAUSED' });
});
it('三十二层达到开店上限，拒绝继续创建', async () => {
  const { tenant, admin, email, agent } = await setup();
  await admin('agents', { email });
  let child = tenant;
  await db.transaction(async (tx) => {
    for (let level = 0; level < 32; level++) {
      const parent = randomUUID();
      await tx.execute(sql`insert into tenants(tenant,slug) values(${parent},${parent})`);
      await tx.execute(sql`insert into accounts(tenant,email,role,password_hash) values
 (${parent},'parent@example.test','agent','disabled'),(${parent},'admin@example.test','admin','disabled')`);
      await tx.execute(sql`insert into branches(parent,agent,branch,administrator)
 select a.tenant,a.buyer,b.tenant,b.buyer from accounts a cross join accounts b
 where a.tenant=${parent} and a.role='agent' and b.tenant=${child} and b.role='admin'`);
      child = parent;
    }
  });
  expect(await (await agent('branches')).json()).toMatchObject({ depth: 32 });
  expect(
    (await agent('branches', { slug: randomUUID(), password: randomUUID(), confirmed: true })).status
  ).toBe(403);
});

it('域名持有证明和审核缺一不可，撤销后停止映射，开关只约束新交易', async () => {
  vi.stubEnv('STORE_ORIGIN', 'https://example.test');
  const { admin, agent, email, token } = await setup();
  expect((await admin('agents', { email })).status).toBe(200);
  const actor = await session(db, token);
  if (!actor) throw new Error('代理未登入');
  const branch = { slug: randomUUID(), password: randomUUID(), confirmed: true };
  expect((await agent('branches', branch)).status).toBe(200);
  const hostname = `${branch.slug}.example.test`;
  const policy = { revision: 0, main_hostnames: 'example.test', saas_allow_own_payment_global: false };
  expect((await admin('branches/policy', policy)).status).toBe(200);
  expect((await admin('branches/policy', policy)).status).toBe(409);
  expect((await agent('branches/policy', policy)).status).toBe(403);
  expect((await agent('branches/domains', { slug: branch.slug, hostname: 'example.test' })).status).toBe(409);
  const registration = await agent('branches/domains', { slug: branch.slug, hostname });
  expect(registration.status).toBe(200);
  const { domain } = (await registration.json()) as { domain: { id: number; verification_token: string } };
  const path = `branches/domains/${domain.id}`;
  const { changeDomain } = await import('./governance.ts');
  expect(await (await admin('branches/policy')).json()).toMatchObject({ main_hostnames: 'example.test' });
  const { tenantDatabase, withTenant } = await import('../database/scope.ts');
  const [{ buyer }] = await db.execute<{ buyer: string }>(
    sql`select buyer from accounts where tenant=${actor.tenant} and role='admin'`
  );
  const verify = (admin: boolean, value: string) =>
    withTenant(actor.tenant, () =>
      changeDomain(
        tenantDatabase(db),
        admin ? { tenant: actor.tenant, buyer, role: 'admin' } : actor,
        domain.id,
        { action: admin ? 'approve' : 'verify' },
        async (name) => (name === `_accthub-verify.${hostname}` ? [[value]] : [])
      )
    );
  await expect(verify(false, 'other')).rejects.toThrow('INVALID');
  await expect(verify(false, domain.verification_token)).resolves.toMatchObject({ status: 'pending_review' });
  await expect(verify(true, domain.verification_token)).resolves.toMatchObject({ status: 'active' });
  expect((await agent(path, { action: 'primary' })).status).toBe(200);
  expect(await (await api('', `https://${hostname}`)('site')).json()).toMatchObject({ slug: branch.slug });
  const { token: branchToken } = (await (
    await api('')('auth/login', { slug: branch.slug, email, password: branch.password })
  ).json()) as { token: string };
  const child = api(branchToken);
  expect(await (await child('branches/plugins')).json()).toMatchObject({ plugins: [] });
  expect((await child('branches/plugins', { enabled: false, provider: 'stripe' })).status).toBe(403);
  expect((await admin('branches/policy', { revision: 1, saas_allow_own_payment_global: true })).status).toBe(
    200
  );
  expect(await (await agent('branches/summary')).json()).toMatchObject({
    account: { allow_own_payment: true, allow_private_products: true },
  });
  expect(
    (await agent('branches/controls', { buyer: actor.buyer, allow_own_payment_override: 0 })).status
  ).toBe(403);
  expect(
    (await admin('branches/controls', { buyer: actor.buyer, allow_own_payment_override: 0 })).status
  ).toBe(200);
  expect(await (await agent('branches/summary')).json()).toMatchObject({
    account: { allow_own_payment: false, allow_private_products: true },
  });
  expect((await child('branches/plugins', { enabled: false, provider: 'stripe' })).status).toBe(403);
  expect(
    (await admin('branches/controls', { buyer: actor.buyer, allow_own_payment_override: null })).status
  ).toBe(200);
  expect((await child('branches/plugins', { enabled: false, provider: 'stripe' })).status).toBe(200);
  expect((await child('topups', {})).status).toBe(403);
  expect((await admin(path, { action: 'revoke' })).status).toBe(200);
  expect((await api('', `https://${hostname}`)('site')).status).toBe(404);
  expect((await agent(path, { action: 'remove' })).status).toBe(200);
  const ticket = await child('support/tickets', { subject: '咨询', topic: 'other', body: '仅供分店查看' });
  const { id } = (await ticket.json()) as { id: number };
  expect((await agent('branches/escalate', { slug: branch.slug, id, note: '请协助' })).status).toBe(200);
  expect((await agent('branches/escalate', { slug: branch.slug, id })).status).toBe(200);
  expect(await (await child(`support/tickets/${id}`)).json()).toMatchObject({ escalated: true });
  expect(await (await admin('support/tickets?view=inbox')).json()).toMatchObject({ total: 1 });
});

it('上级仅能管理直属代理，不能解除管理员冻结，同一冻结只记一次', async () => {
  const { tenant, admin, agent, email, token } = await setup();
  expect((await admin('agents', { email })).status).toBe(200);
  const actor = await session(db, token);
  if (!actor) throw new Error('代理未登入');
  const buyer = randomUUID();
  await db.execute(sql`insert into accounts(tenant,buyer,email,password_hash,role)
       values(${tenant},${buyer},'direct@example.test','disabled','agent')`);
  const path = 'branches/controls';
  const freeze = { buyer, status: 'suspended' };
  const resume = { buyer, status: 'active' };
  expect((await agent(path, freeze)).status).toBe(403);
  await db.execute(
    sql`insert into agent_relations(tenant,buyer,parent,bps) values (${tenant},${buyer},${actor.buyer},1)`
  );
  expect((await agent(path, freeze)).status).toBe(200);
  expect((await agent(path, freeze)).status).toBe(200);
  expect(
    await db.execute(sql`select 1 from member_actions where tenant=${tenant} and buyer=${buyer}`)
  ).toHaveLength(1);
  expect(await (await agent('branches/summary')).json()).toMatchObject({
    children: [{ buyer, suspended: true }],
  });
  expect((await agent(path, resume)).status).toBe(200);
  expect((await admin(path, freeze)).status).toBe(200);
  expect((await agent(path, resume)).status).toBe(403);
  expect((await admin(path, resume)).status).toBe(200);
  expect(await (await agent('branches/summary')).json()).toMatchObject({
    children: [{ buyer, suspended: false }],
  });
});

it('管理员提额后只允许一个并发开店成功，域名、登录与工单按店铺隔离，降额不删除店铺', async () => {
  vi.stubEnv('STORE_ORIGIN', 'https://example.test');
  const { agent, admin, email, token } = await setup();
  await admin('agents', { email });
  const actor = await session(db, token);
  if (!actor) throw new Error('代理未登入');
  const create = () => ({ slug: randomUUID(), password: randomUUID(), confirmed: true });
  const first = create(),
    next = [create(), create()];
  expect((await agent('branches', first)).status).toBe(200);
  const policy = { buyer: actor.buyer, shop_limit: 2 };
  expect((await agent('branches/controls', policy)).status).toBe(403);
  expect((await admin('branches/controls', policy)).status).toBe(200);
  const results = await Promise.all(next.map((input) => agent('branches', input)));
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const second = next[results.findIndex((r) => r.status === 200)];
  const list = (await (await agent('branches')).json()) as {
    shopLimit: number;
    items: { branch: string; slug: string }[];
  };
  expect(list.shopLimit).toBe(2);
  expect(new Set(list.items.map((i) => i.branch)).size).toBe(2);
  expect((await api('')('auth/login', { email, slug: first.slug, password: second.password })).status).toBe(
    401
  );
  expect((await agent('branches/domains', { hostname: 'other.example.test' })).status).toBe(400);
  for (const { slug } of [first, second]) {
    const hostname = `${slug}.example.test`;
    const response = await agent('branches/domains', { slug, hostname });
    expect(await response.json()).toMatchObject({ domain: { agent_slug: slug, is_primary: true } });
    expect(await (await agent(`branches/domains?slug=${slug}`)).json()).toMatchObject({
      items: [{ hostname }],
      quota: { used_custom_domains: 1 },
    });
  }
  const { token: childToken } = (await (
    await api('')('auth/login', { email, slug: second.slug, password: second.password })
  ).json()) as { token: string };
  const { id } = (await (
    await api(childToken)('support/tickets', { subject: '咨询', topic: 'other', body: '仅第二家店可处理' })
  ).json()) as { id: number };
  expect((await agent('branches/escalate', { slug: first.slug, id })).status).toBe(404);
  expect((await admin('branches/controls', { ...policy, shop_limit: 0 })).status).toBe(200);
  expect((await agent('branches', create())).status).toBe(409);
  expect((await agent('branches/escalate', { slug: second.slug, id })).status).toBe(200);
  expect(await (await agent('branches')).json()).toMatchObject({ shopLimit: 0, items: list.items });
});

it('默认一级，开店数不能代替额外层级授权，祖先撤权后仍可查看原分店', async () => {
  const { tenant, admin, email, agent, token } = await setup();
  await admin('agents', { email });
  const actor = await session(db, token);
  if (!actor) throw new Error('未登录');
  const open = () => ({ slug: randomUUID(), password: randomUUID(), confirmed: true });
  const first = open();
  expect((await agent('branches', first)).status).toBe(200);
  const [child] = await client`select branch,administrator from branches where parent=${tenant}`;
  const owner = api(await issueSession(db, child.branch, child.administrator));
  const next = randomUUID();
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${child.branch},${next},'next@example.org','-','agent')`;
  const nested = api(await issueSession(db, child.branch, next));
  expect((await owner('branches/controls', { buyer: next, shop_limit: 2 })).status).toBe(200);
  expect(await (await nested('branches')).json()).toMatchObject({ depth: 1, shopLimit: 0 });
  expect((await nested('branches', open())).status).toBe(403);
  const permission = { buyer: actor.buyer, extra_levels: 1 };
  expect((await agent('branches/controls', permission)).status).toBe(403);
  expect((await admin('branches/controls', permission)).status).toBe(200);
  expect(await (await nested('branches')).json()).toMatchObject({ depth: 1, shopLimit: 2 });
  const second = open();
  expect((await nested('branches', second)).status).toBe(200);
  expect((await admin('branches/controls', { ...permission, extra_levels: 0 })).status).toBe(200);
  expect((await nested('branches', open())).status).toBe(403);
  expect(await (await nested('branches')).json()).toMatchObject({
    shopLimit: 0,
    items: [{ slug: second.slug }],
  });
});
