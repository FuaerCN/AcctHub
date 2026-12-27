import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { issueSession } from './index.ts';

it('员工邀请只对本店受邀人有效，岗位最小授权且撤销结束原会话', async () => {
  if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离数据库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 3 });
  const db = drizzle(client),
    app = createApp(db);
  try {
    async function account(tenant: string, role: string, email: string) {
      const buyer = randomUUID();
      await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},${email},${role},'-')`;
      return issueSession(db, tenant, buyer);
    }
    const tenant = randomUUID(),
      other = randomUUID(),
      email = 'worker@example.org';
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${other},${other})`;
    const owner = await account(tenant, 'admin', 'shop@example.org'),
      worker = await account(tenant, 'member', email),
      peer = await account(other, 'member', email);
    const send = (token: string, path: string, body?: object) =>
      app.request(`/api/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    const invite = { action: 'invite', email, duty: 'procurement' };
    expect((await send(worker, 'staff', invite)).status).toBe(403);
    const attempts = await Promise.all([send(owner, 'staff', invite), send(owner, 'staff', invite)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await (await send(peer, 'staff')).json()).toEqual([]);
    const [invitation] = (await (await send(worker, 'staff')).json()) as { id: string }[];
    const accept = { action: 'accept', id: invitation.id };
    expect((await send(peer, 'staff', accept)).status).toBe(409);
    expect((await send(worker, 'manage/supply')).status).toBe(403);
    expect((await send(worker, 'staff', accept)).status).toBe(200);
    expect((await send(worker, 'manage/supply')).status).toBe(200);
    expect((await send(worker, 'manage/desk/summary')).status).toBe(403);
    expect(
      (
        await send(worker, 'manage/supply', {
          mode: 'isolate',
          sku: randomUUID(),
          id: randomUUID(),
          reason: '测试',
        })
      ).status
    ).toBe(403);
    expect((await send(owner, 'staff', { action: 'revoke', id: invitation.id })).status).toBe(200);
    expect((await send(worker, 'manage/supply')).status).toBe(401);
  } finally {
    await client.end();
  }
});
