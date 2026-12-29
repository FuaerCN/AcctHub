import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installUsdt } from '../../apps/api/usdt.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { networks, proof, quote, recheck } from './index.ts';
import { pollUsdt } from './poll.ts';
import { marketRate } from './rate.ts';
import { refund } from './returns.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少独立测试库');
const client = postgres(url),
  db = drizzle(client);
afterAll(() => client.end());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const topic = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hex = (digit: string) => digit.repeat(40);
const sender = 'TUe6BwpA7sVTDKaJQoia7FWZpC9sK8WM2t';
it.each(['TRC20', 'ERC20', 'BEP20'] as const)(
  '%s 自动入账、重复冻结、未知只查与逐项回执验证',
  async (network) => {
    const tron = network === 'TRC20';
    const address = tron ? 'TRXcKoEvHr6Y38VMcDYGBEYKznvH3XUX4g' : `0x${hex('a')}`;
    const contract = tron ? 'TT5rFsXYCrnzdE2q1WdR9F2SuVY59A4hoM' : `0x${hex('b')}`;
    const rpc = 'https://rpc.invalid';
    const config = networks(
      JSON.stringify([{ network, address, contract, rpc, confirmations: 3, cnyRate: '6.0000' }])
    );
    const tenant = randomUUID(),
      buyer = randomUUID(),
      staff = randomUUID(),
      admin = { tenant, buyer: staff, role: 'admin' as const };
    await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
    await db.execute(
      sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'b@example.org','member','-'),(${tenant},${staff},'a@example.org','admin','-')`
    );
    const actor = { tenant, buyer };
    const app = new Hono<{ Variables: { actor: Actor } }>();
    app.use('/api/*', async (c, next) => {
      c.set('actor', actor);
      await next();
    });
    installUsdt(app, db, config);
    expect(await (await app.request('/api/usdt')).text()).not.toContain('rpc.invalid');
    const origin = 'https://custody.invalid';
    vi.stubEnv('USDT_CUSTODY_ORIGIN', origin);
    vi.stubEnv('USDT_CUSTODY_TOKEN', 'offline-only');
    vi.stubEnv('COINGECKO_DEMO_KEY', 'offline-only');
    const hash = '1'.repeat(64),
      outgoing = '2'.repeat(64);
    let mode = 'wrong-chain',
      postCount = 0;
    let submitted: Record<string, unknown> = {};
    let holdAtPost = 0n;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (init.redirect !== 'error') throw new Error('不可跟随跳转');
      if (input.startsWith('https://api.coingecko.com/'))
        return Response.json({ tether: { cny: 7.25, last_updated_at: Math.floor(Date.now() / 1000) } });
      if (input.startsWith(origin)) {
        if (init.method === 'POST') {
          postCount++;
          submitted = JSON.parse(String(init.body));
          holdAtPost = await balance(db, tenant, 'usdt_refund_pending');
          throw new Error('模拟提交后断线');
        }
        if (mode === 'failed')
          return Response.json({ ...submitted, state: 'failed', final: true, broadcast: false, txid: null });
        return Response.json({
          ...submitted,
          state: 'paid',
          txid: outgoing,
          units: mode === 'mismatch' ? '1' : submitted.units,
        });
      }
      if (!input.startsWith(rpc)) throw new Error('未模拟的地址');
      const { method, params, value } = z
        .object({
          method: z.string().optional(),
          params: z.array(z.unknown()).optional(),
          value: z.string().optional(),
        })
        .parse(JSON.parse(String(init.body)));
      const result = (result: unknown) => Response.json({ id: 1, jsonrpc: '2.0', result });
      if (method === 'eth_chainId')
        return result(
          mode === 'wrong-chain' ? '0x5' : { TRC20: '0x2b6653dc', ERC20: '0x1', BEP20: '0x38' }[network]
        );
      // 模拟区块与报价、退款共用实验库时钟，避免宿主机跨秒偏差。
      const [{ seconds }] = await db.execute<{ seconds: number }>(
        sql`SELECT floor(extract(epoch FROM clock_timestamp()))::int seconds`
      );
      const current = Number(seconds) + (mode === 'future' ? 3600 : mode === 'stale' ? -3600 : 0);
      const head = mode === 'early' ? 11 : 12;
      const blockHash = `0x${'a'.repeat(64)}`;
      if (method === 'eth_blockNumber') return result(`0x${head.toString(16)}`);
      if (method === 'eth_getBlockByNumber')
        return result({ hash: blockHash, number: '0xa', timestamp: `0x${current.toString(16)}` });
      if (input.endsWith('getnowblock'))
        return Response.json({ block_header: { raw_data: { number: head } } });
      const txid = tron ? value : String(params?.[0]).slice(2);
      const reverse = txid === outgoing;
      const prefix = tron ? '' : '0x';
      const word = (digit: string) => prefix + hex(digit).padStart(64, '0');
      const amount = 100001n * (network === 'BEP20' ? 100000000000000n : 100n);
      const event = {
        address: prefix + hex('b'),
        transactionHash: tron ? undefined : `0x${txid}`,
        topics: [
          prefix + topic,
          word(reverse ? 'a' : 'c'),
          word(reverse ? (mode === 'bad-target' ? 'd' : 'c') : 'a'),
        ],
        data: prefix + amount.toString(16).padStart(64, '0'),
      };
      if (tron)
        return Response.json({
          id: txid,
          receipt: { result: 'SUCCESS' },
          blockTimeStamp: current * 1000,
          blockNumber: 10,
          log: [event],
        });
      return result({
        status: '0x1',
        transactionHash: `0x${txid}`,
        blockHash,
        blockNumber: '0xa',
        logs: [event],
      });
    });
    await quote(db, actor, { requestId: randomUUID(), network, whole: 10 }, config);
    const [row] = await db.execute<{ id: string; cents: string; source: string }>(
      sql`SELECT id,cents::text,source FROM usdt_topups WHERE tenant=${tenant}`
    );
    expect(row).toMatchObject({ source: 'coingecko', cents: '7250' });
    await proof(db, actor, { id: row.id, hash });
    await pollUsdt(db, config);
    mode = 'early';
    await recheck(db, admin, row.id);
    await pollUsdt(db, config);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
    for (const invalid of ['future', 'stale']) {
      mode = invalid;
      await recheck(db, admin, row.id);
      await pollUsdt(db, config);
      expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
    }
    // 应用时钟落后数据库一分钟，不得误拒数据库有效期内的区块。
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60000);
    mode = 'valid';
    await recheck(db, admin, row.id);
    await Promise.all([pollUsdt(db, config), pollUsdt(db, config)]);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(7250n);
    clock.mockRestore();
    const start = () => refund(db, admin, row.id, config);
    await Promise.all([start(), start()]);
    expect(postCount).toBe(1);
    expect(holdAtPost).toBe(7250n);
    expect(submitted).toMatchObject({
      destination: tron ? sender : `0x${hex('c')}`,
      units: '100001',
      deposit: hash,
    });
    const poll = async () => {
      await db.execute(sql`UPDATE usdt_returns SET next_check=now() WHERE topup=${row.id}`);
      await pollUsdt(db, config);
    };
    mode = 'mismatch';
    await poll();
    for (const invalid of ['future', 'stale']) {
      mode = invalid;
      await poll();
      expect(await balance(db, tenant, 'usdt_refund_pending')).toBe(7250n);
    }
    mode = 'bad-target';
    await poll();
    expect(await balance(db, tenant, 'usdt_refund_pending')).toBe(7250n);
    mode = network === 'BEP20' ? 'failed' : 'success';
    await poll();
    await start();
    await poll();
    expect(postCount).toBe(1);
    expect(await balance(db, tenant, 'usdt_refund_pending')).toBe(0n);
    expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(mode === 'failed' ? 7250n : 0n);
    expect((await inspect(db, tenant)).count).toBe(0);
  }
);
it('过期报价不可回退到固定汇率', async () => {
  vi.stubEnv('COINGECKO_DEMO_KEY', 'offline-only');
  vi.stubGlobal('fetch', async () => Response.json({ tether: { cny: 7, last_updated_at: 1 } }));
  expect(await marketRate('7.1234')).toBeNull();
});
