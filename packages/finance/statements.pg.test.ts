import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import {
  compare,
  previewStatement,
  pullStatements,
  readStatement,
  recentChecks,
  statement,
} from './statements.ts';

it('渠道核对去重、日界线、金额与双向缺失，外部不完整日结单不得判平', async () => {
  if (!process.env.ACCT_TEST_URL) throw new Error('缺少测试库');
  const client = postgres(process.env.ACCT_TEST_URL),
    db = drizzle(client);
  try {
    const tenant = randomUUID(),
      buyer = randomUUID(),
      merchant = `acct_${tenant.replaceAll('-', '')}`;
    await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
    await db.execute(
      sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'statements@example.org','admin','-')`
    );
    await db.execute(sql`insert into stripe_merchants values(${tenant},${merchant})`);
    const now = new Date(),
      day = new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
    const receipt = `pi_${randomUUID()}`;
    await db.execute(
      sql`insert into topups(tenant,buyer,request_id,cents,live,state,session_id,payment_id,paid_at,merchant) values(${tenant},${buyer},gen_random_uuid(),500,false,'paid',gen_random_uuid()::text,${receipt},${day}::date::timestamp at time zone 'UTC',${merchant})`
    );
    const line = { merchant, kind: 'payment', receipt, cents: '500' };
    const input = statement.parse({ tenant, day, channel: 'stripe', complete: true, rows: [line] });
    await expect(readStatement(Response.json(input).body)).resolves.toEqual(input);
    await expect(
      readStatement(new Response(JSON.stringify(input) + ' '.repeat(4000000)).body)
    ).rejects.toThrow();
    expect(statement.safeParse({ ...input, rows: [line, line] }).success).toBe(false);
    expect(await compare(db, input, buyer)).toBe(0);
    expect(await compare(db, { ...input, rows: [{ ...input.rows[0], cents: '501' }] }, buyer)).toBe(1);
    expect(await compare(db, { ...input, rows: [{ ...input.rows[0], receipt: 'other' }] }, buyer)).toBe(2);
    const withFee = { ...input, rows: [{ ...input.rows[0], fee: '3' }] };
    const checksBefore = await recentChecks(db, tenant);
    expect(await previewStatement(db, withFee)).toMatchObject({ issues: 0, samples: [] });
    expect(await recentChecks(db, tenant)).toHaveLength(checksBefore.length);
    expect(await client`select 1 from processing_fees where tenant=${tenant}`).toHaveLength(0);
    expect(await compare(db, withFee, buyer)).toBe(0);
    expect(await compare(db, withFee, buyer)).toBe(0);
    const changedFee = { ...input, rows: [{ ...input.rows[0], fee: '4' }] };
    const diff = await previewStatement(db, changedFee);
    expect(diff).toMatchObject({ issues: 1, samples: [{ code: 'fee', local: '3', external: '4' }] });
    expect(await compare(db, changedFee, buyer)).toBe(1);
    expect((await recentChecks(db, tenant))[0].samples).toEqual(diff.samples);
    expect(
      await client`select cents::text from ledger_entries where tenant=${tenant} and debit='processing_expense'`
    ).toEqual([{ cents: '3' }]);
    for (const channel of ['alipay', 'epay', 'usdt'] as const)
      expect(await compare(db, { ...input, channel, rows: [] }, buyer)).toBe(0);
    vi.stubEnv(
      'STATEMENT_FEEDS',
      JSON.stringify([{ tenant, channel: 'stripe', url: 'https://mock.invalid/', token: 'test' }])
    );
    await expect(
      pullStatements(db, async () => Response.json({ ...input, complete: false }))
    ).rejects.toThrow();
    await Promise.all([1, 2].map(() => pullStatements(db, async () => Response.json(input))));
    const revised = { ...input, rows: [] };
    await pullStatements(db, async () => Response.json(revised));
    await pullStatements(db, async () => Response.json(input));
    expect((await recentChecks(db, tenant)).slice(0, 3).map((r) => r.issues)).toEqual([0, 1, 0]);
    await db.execute(
      sql`insert into topups(tenant,buyer,request_id,cents,live,state,session_id,payment_id,paid_at,merchant) values(${tenant},${buyer},gen_random_uuid(),500,false,'paid',gen_random_uuid()::text,gen_random_uuid()::text,${day}::date::timestamp at time zone 'UTC',${merchant})`
    );
    await pullStatements(db, async () => Response.json(input));
    const results = await recentChecks(db, tenant);
    expect(results).toHaveLength(13);
    expect(results[0].issues).toBe(1);
    expect(JSON.stringify(results)).not.toContain(receipt);
    const rows = Array.from({ length: 10000 }, (_, i) => ({ ...input.rows[0], receipt: `external_${i}` }));
    expect(await compare(db, { ...input, rows }, buyer)).toBe(10002);
    const [report] = await recentChecks(db, tenant);
    expect(report.issues).toBe(10002);
    expect(report.samples).toHaveLength(20);
    vi.stubEnv(
      'STATEMENT_FEEDS',
      JSON.stringify([
        {
          tenant,
          channel: 'stripe',
          url: 'https://mock.invalid/',
          token: 'test',
          stripeActivityMerchant: merchant,
        },
      ])
    );
    const csv =
      'created_utc,payment_intent_id,source_id,reporting_category,currency,gross,fee,net\n' +
      day +
      ' 01:11:10,' +
      receipt +
      ',ch_abc,charge,cny,5,0.03,4.97';
    await pullStatements(db, async () => new Response(csv));
    expect((await recentChecks(db, tenant))[0]).toMatchObject({ issues: 1, external: 1, local: 2 });
    await expect(
      pullStatements(db, async () => new Response(csv.replace(day, '2020-01-01')))
    ).rejects.toThrow();
    expect(JSON.stringify(report.samples)).not.toContain('external_');
  } finally {
    vi.unstubAllEnvs();
    await client.end();
  }
});
