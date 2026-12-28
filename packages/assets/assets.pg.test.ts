import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('需要隔离测试库和受限角色');
const userUrl = new URL(url);
userUrl.username = 'accthub_runtime';
userUrl.password = process.env.STORE_RUNTIME_PASSWORD;
const sql = postgres(url, { max: 1 });
const runtime = postgres(userUrl.href, { max: 4 });
const db = drizzle(sql);
const app = createApp(drizzle(runtime));
afterAll(async () => {
  await runtime.end();
  await sql.end();
});
const client = (token: string) => (path: string, input?: object) =>
  app.request(`/api/${path}`, {
    method: input ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: input ? JSON.stringify(input) : undefined,
  });
async function fixture() {
  const admin = await createTenant(db, randomUUID(), 'admin@example.org', randomUUID()),
    tenant = admin.tenant;
  const owner = client(await issueSession(db, tenant, admin.buyer));
  const buyer = randomUUID();
  await sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${buyer},'buyer@example.org','-')`;
  const user = client(await issueSession(db, tenant, buyer));
  await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 5000n);
  const { sku } = (await (
    await owner('offers', { title: '软件', available: 15, cost: '100', price: '500' })
  ).json()) as { sku: string };
  const config = {
    sku,
    revision: 0,
    days: 30,
    devices: 1,
    guide: '使用说明',
    filename: null,
    digest: null,
    downloads: 0,
    downloadDays: 0,
    updates: false,
  };
  const cmd = { sku, requestId: randomUUID(), expectedCents: '500' };
  const claim = async () => {
    const { id } = (await (await user('orders', cmd)).json()) as { id: string };
    expect((await user(`orders/${id}/claim`, {})).status).toBe(200);
    return id;
  };
  const items = async () => {
    const r = await user('assets');
    expect(r.status).toBe(200);
    return (
      (await r.json()) as {
        items: {
          id: string;
          days: number;
          expiresAt: string;
          devices: { fingerprint: string }[];
          state: string;
          used: number;
        }[];
      }
    ).items;
  };
  return { tenant, owner, user, config, cmd, claim, items };
}

it('受限角色保留预留时的订阅与设备配额，续费重放和冲正不重复增减期限', async () => {
  const { tenant, owner, user, config, cmd, claim, items } = await fixture();
  expect((await user('manage/assets', config)).status).toBe(403);
  expect((await owner('manage/assets', config)).status).toBe(200);
  expect((await user('checkout', cmd)).status).toBe(200);
  expect((await owner('manage/assets', { ...config, revision: 1, days: 10, devices: 2 })).status).toBe(200);
  expect((await owner('manage/assets', config)).status).toBe(409);
  const id = await claim();
  const [asset] = await items();
  expect(asset.days).toBe(30);
  const path = `assets/${id}/license`;
  const devices = ['first', 'second'].map((device) => ({ action: 'activate', device, label: device }));
  expect((await owner(path, devices[0])).status).toBe(409);
  const answers = await Promise.all(devices.map((d) => user(path, d)));
  expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
  const device = devices[answers.findIndex((r) => r.ok)].device;
  expect(await (await user(path, { action: 'verify', device })).json()).toEqual({ active: true });
  const [active] = await items();
  expect(active.devices).toHaveLength(1);
  expect((await user(path, { action: 'detach', fingerprint: active.devices[0].fingerprint })).status).toBe(
    200
  );
  expect(await (await user(path, { action: 'verify', device })).json()).toEqual({ active: false });
  await sql`update offers set instant=true where tenant=${tenant}`;
  expect(
    (
      await owner(`manage/forms/${cmd.sku}`, {
        revision: 0,
        days: 3,
        fields: [{ label: '接收邮箱', kind: 'email', required: true, limit: 80, options: [] }],
      })
    ).status
  ).toBe(200);
  const input = {
    revision: 2,
    expectedCents: '500',
    requestId: randomUUID(),
    form: { revision: 1, values: ['delivery@example.org'] },
  };
  expect((await user(`assets/${id}/renew`, { ...input, form: undefined })).status).toBe(409);
  const retry = () => user(`assets/${id}/renew`, input);
  const [first, again] = await Promise.all([retry(), retry()]);
  expect(first.status).toBe(200);
  const child = (await first.json()) as { id: string };
  expect(await again.json()).toEqual(child);
  expect(
    (await user(`assets/${id}/renew`, { ...input, form: { revision: 1, values: ['changed@example.org'] } }))
      .status
  ).toBe(409);
  expect((await user(`assets/${id}/renew`, { ...input, form: undefined })).status).toBe(200);
  expect(await (await user('store')).json()).toMatchObject({ balance: '4000' });
  const next = await items();
  expect(next).toHaveLength(1);
  expect(Date.parse(next[0].expiresAt) - Date.parse(asset.expiresAt)).toBe(10 * 86400000);
  expect((await owner('finance/reversals', { id: child.id, reason: '续费退回' })).status).toBe(200);
  expect((await items())[0].expiresAt).toEqual(asset.expiresAt);
  expect((await owner('finance/reversals', { id, reason: '撤销授权' })).status).toBe(200);
  expect((await items())[0].state).toBe('revoked');
  expect((await user(path, devices[0])).status).toBe(409);
  expect((await user(`assets/${id}/renew`, { ...input, requestId: randomUUID() })).status).toBe(409);
  expect(await (await user('store')).json()).toMatchObject({ balance: '5000' });
});

it('收藏按买家隔离，下载先验摘要，同号重试不计次，越权、损坏、超限与撤销均拒绝', async () => {
  const { tenant, owner, user, config, claim, items } = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'accthub-assets-'));
  vi.stubEnv('ASSET_FILES_DIR', root);
  try {
    await mkdir(join(root, tenant));
    const content = '合成文件';
    const digest = createHash('sha256').update(content).digest('hex');
    const file = join(root, tenant, digest);
    await writeFile(file, content);
    expect(
      (await owner('manage/assets', { ...config, filename: '测试.txt', digest, downloads: 1 })).status
    ).toBe(200);
    const id = await claim();
    for (const enabled of [true, true, false]) {
      expect((await user('assets/favorites', { sku: config.sku, enabled })).status).toBe(200);
      expect(await (await user('assets/favorites')).json()).toEqual(enabled ? [config.sku] : []);
      expect(await (await owner('assets/favorites')).json()).toEqual([]);
    }
    const target = `assets/${id}/download`;
    const ids = [randomUUID(), randomUUID()];
    expect((await owner(target, { digest, requestId: ids[0] })).status).toBe(409);
    expect((await user(target, { digest: '0'.repeat(64), requestId: ids[0] })).status).toBe(409);
    await writeFile(file, '损坏');
    expect((await user(target, { digest, requestId: ids[0] })).status).toBe(409);
    expect((await items())[0].used).toBe(0);
    await writeFile(file, content);
    const attempts = await Promise.all(ids.map((requestId) => user(target, { digest, requestId })));
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
    const index = attempts.findIndex((r) => r.ok);
    expect(await attempts[index].text()).toBe(content);
    const requestId = ids[index];
    expect(await (await user(target, { digest, requestId })).text()).toBe(content);
    expect((await items())[0].used).toBe(1);
    expect((await owner('finance/reversals', { id, reason: '文件撤销' })).status).toBe(200);
    expect((await user(target, { digest, requestId })).status).toBe(409);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('批量续费同号重试只扣一次，重复来源拒绝，末项版本变化时整批回滚', async () => {
  const { owner, user, config, cmd, claim } = await fixture();
  expect((await owner('manage/assets', config)).status).toBe(200);
  const a = await claim();
  const { id: b } = z
    .object({ id: z.uuid() })
    .parse(await (await user('orders', { ...cmd, requestId: randomUUID() })).json());
  expect((await user(`orders/${b}/claim`, {})).status).toBe(200);
  const rows = [a, b]
    .sort()
    .map((id) => ({ id, revision: 1, requestId: randomUUID(), expectedCents: '500' }));
  const send = (items: typeof rows) => user('assets/renew', items);
  expect((await send([rows[0], rows[0]])).status).toBe(400);
  expect((await send([rows[0], { ...rows[1], revision: 5 }])).status).toBe(409);
  expect(await (await user('store')).json()).toMatchObject({ balance: '4000' });
  expect((await send(rows)).status).toBe(200);
  expect((await send([...rows].reverse())).status).toBe(200);
  expect(await (await user('store')).json()).toMatchObject({ balance: '3000' });
});
