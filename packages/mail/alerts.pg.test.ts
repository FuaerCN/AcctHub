import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { queueAlerts } from './alerts.ts';
import { drainMail, notify } from './index.ts';

it('异常和暂停只通知店内管理员，竞争调度只排一次，外部仅用测试网关', async () => {
  if (!process.env.ACCT_TEST_URL) throw new Error('缺少测试库');
  const client = postgres(process.env.ACCT_TEST_URL),
    db = drizzle(client);
  try {
    const tenant = randomUUID(),
      buyer = randomUUID();
    vi.stubEnv('MAIL_BRANDS', JSON.stringify({ [tenant]: { subject: '测试店', footer: '营业时间' } }));
    vi.stubEnv('MAIL_FROM', 'admin@example.org');
    vi.stubEnv('STORE_MAIL_KEY', randomBytes(32).toString('hex'));
    vi.stubEnv('MAIL_GATEWAY_URL', 'https://test.invalid/mail');
    vi.stubEnv('MAIL_GATEWAY_TOKEN', 'test');
    const delivered: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url !== 'https://test.invalid/mail') throw new Error('不允许外部请求');
      delivered.push(String(init.body));
      return Response.json({ id: randomUUID() });
    });
    await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
    await db.execute(
      sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'notify@example.org','admin','-'),(${tenant},gen_random_uuid(),'user@example.org','member','-')`
    );
    await db.execute(
      sql`insert into finance_alerts(tenant,checked_at,issues,samples) values(${tenant},now(),1,'{"private":"internal"}')`
    );
    await db.execute(
      sql`insert into pause_log(tenant,version,buyer,paused,reason) values(${tenant},1,${buyer},true,'internal')`
    );
    await Promise.all([queueAlerts(db, tenant), queueAlerts(db, tenant)]);
    const rows = await db.execute(sql`select buyer from mail_outbox where tenant=${tenant}`);
    expect(rows.map((r) => r.buyer)).toEqual([buyer, buyer]);
    await drainMail(db, tenant);
    expect(delivered).toHaveLength(2);
    expect(delivered.join()).toContain('营业时间');
    expect(delivered.join()).not.toContain('internal');
    expect(delivered.join()).toContain('notify@example.org');
    vi.stubEnv('MAIL_GATEWAY_URL', '');
    vi.stubEnv('RESEND_API_KEY', 'test');
    const resend = vi.fn(async () => Response.json({ id: randomUUID() }));
    vi.stubGlobal('fetch', resend);
    await notify(db, { tenant, buyer }, 'registered');
    await drainMail(db, tenant);
    expect(resend).toHaveBeenCalledWith('https://api.resend.com/emails', expect.anything());
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await client.end();
  }
});
