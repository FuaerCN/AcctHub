import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

export const hosts = ['settlement.test'];
const url = `https://${hosts[0]}/daily`;

export async function configure({ tenant, buyer, sql, seed }) {
  const owner = randomUUID(),
    id = randomUUID(),
    merchant = `acct_${id.replaceAll('-', '')}`;
  const payment = `pi_${randomUUID()}`,
    refund = `re_${randomUUID()}`;
  const token = randomUUID(),
    control = randomUUID();
  const now = Date.now(),
    date = (n) => new Date(now - n * 86400000).toISOString().slice(0, 10);
  const first = date(2),
    second = date(1),
    today = date(0);
  const paid = `${first}T23:59:59Z`,
    held = `${second}T00:00:00Z`,
    resolved = `${second}T00:00:01Z`;
  await sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${owner},'client@example.test','-')`;
  await sql`insert into topups(id,tenant,buyer,request_id,cents,live,merchant,created_at,paid_at,state,payment_id,session_id)
 values(${id},${tenant},${owner},gen_random_uuid(),1234,false,${merchant},${paid},${paid},'paid',${payment},${randomUUID()})`;
  await sql`insert into stripe_returns(topup,tenant,buyer,actor,cents,live,merchant,payment_id,created_at,resolved_at,state,refund_id,reason)
 values(${id},${tenant},${owner},${buyer},1234,false,${merchant},${payment},${held},${resolved},'succeeded',${refund},'临时跨期样本')`;
  // 只有实验预置连接可明确指定历史入账时间。后续所有业务均以运行角色执行。
  const wallet = `wallet:${owner}`;
  await seed`insert into ledger_entries(tenant,event,debit,credit,cents,posted_at) values
 (${tenant},${`topup:${id}`},'stripe_clearance',${wallet},1234,${paid}),
 (${tenant},${`return_hold:${id}`},${wallet},'stripe_refund_pending',1234,${held}),
 (${tenant},${`return_paid:${id}`},'stripe_refund_pending','stripe_clearance',1234,${resolved})`;
  return {
    env: { STATEMENT_FEEDS: JSON.stringify([{ tenant, channel: 'stripe', url, token }]) },
    config: { tenant, merchant, payment, refund, token, control, first, second, today },
  };
}

let revision = 'wrong';
export async function handle(request, config) {
  const { pathname, searchParams } = new URL(request.url);
  const auth = request.headers.get('authorization');
  if (request.method === 'POST' && pathname === '/revision' && auth === `Bearer ${config.control}`) {
    const next = await request.text();
    if (!['wrong', 'incomplete', 'correct'].includes(next)) return new Response(null, { status: 400 });
    revision = next;
    return new Response(null, { status: 204 });
  }
  if (request.method !== 'GET' || pathname !== '/daily' || auth !== `Bearer ${config.token}`)
    return new Response(null, { status: 403 });
  const day = searchParams.get('day'),
    channel = searchParams.get('channel');
  if (day !== config.second || channel !== 'stripe') return new Response(null, { status: 400 });
  return Response.json({
    tenant: config.tenant,
    day,
    channel,
    complete: revision !== 'incomplete',
    rows: [
      {
        merchant: config.merchant,
        kind: 'refund',
        receipt: config.refund,
        cents: revision === 'wrong' ? '1235' : '1234',
      },
    ],
  });
}

export async function exercise({ tenant, buyer, sql, db, call, config }) {
  const { pullStatements } = await import('../../packages/finance/statements.ts');
  const { first, second, today, merchant, payment } = config;
  const path = '/api/finance/statements';
  const history = () => call(path);
  const check = (from, to, close = true, status = 200) => call(`${path}/period`, { from, to, close }, status);
  const revision = async (next) => {
    const response = await fetch(`https://${hosts[0]}/revision`, {
      method: 'POST',
      body: next,
      headers: { Authorization: `Bearer ${config.control}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 204);
  };
  const auto = () =>
    sql`select id,issues from statement_checks where tenant=${tenant} and actor is null and channel='stripe' and day=${second} order by checked_at`;
  // 等待 jobs 启动时自动拉取昨日结算单；修订时直接触发相同任务，避免等待小时周期。
  for (let n = 0; n < 40 && !(await auto()).length; n++) await wait(200);
  const [bad] = await auto();
  assert.equal(bad?.issues, 1, '未收到自动拉取的昨日差异单');
  assert.equal((await history()).items[0].samples[0].code, 'amount');
  assert.equal((await check(first, second)).outcome, 'blocked');
  const paymentSheet = {
    tenant,
    day: first,
    channel: 'stripe',
    complete: true,
    rows: [{ merchant, kind: 'payment', receipt: payment, cents: '1234' }],
  };
  assert.equal((await call(path, paymentSheet)).issues, 0);
  const closed = await check(first, second);
  assert.equal(closed.outcome, 'closed');
  assert.equal((await check(second, today)).outcome, 'blocked');
  await revision('incomplete');
  await assert.rejects(pullStatements(db));
  assert.equal((await auto()).length, 1);
  await revision('correct');
  await Promise.all([pullStatements(db), pullStatements(db)]);
  const rows = await auto();
  assert.deepEqual(
    rows.map((r) => r.issues),
    [1, 0]
  );
  assert.equal((await check(second, today, false)).outcome, 'ready');
  const last = await check(second, today);
  assert.equal(last.outcome, 'closed');
  await check(first, second, true, 409);
  const result = await history();
  assert.equal(result.through, today);
  const settled = result.checks.filter((r) => r.outcome === 'closed');
  assert.deepEqual(
    settled.map((r) => [r.id, r.actor, r.totals.topups, r.totals.returns]),
    [
      [last.id, buyer, '0', '1234'],
      [closed.id, buyer, '1234', '0'],
    ]
  );
  assert.equal(settled[0].evidence.days[0].id, rows[1].id);
  assert.ok(
    result.checks.some((r) => r.outcome === 'blocked' && r.evidence.days.some((d) => d.id === bad.id))
  );
  for (const value of [payment, config.refund, config.token])
    assert.ok(!JSON.stringify(result).includes(value));
  const [ledger] =
    await sql`select count(*)::int as n,sum(cents)::text as total from ledger_entries where tenant=${tenant}`;
  assert.equal(ledger.n, 3);
  assert.equal(ledger.total, '3702');
  const [nonzero] =
    await sql`select count(*)::int as n from ledger_balances where tenant=${tenant} and cents<>0`;
  assert.equal(nonzero.n, 0);
}
