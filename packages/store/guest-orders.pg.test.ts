import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../apps/api/app.ts';
import { balance } from '../ledger/index.ts';
import { approve, configureLimit } from './fulfillment.ts';
import { receive } from './tenders.ts';

it('游客按单隔离，支付与查单口令、交付退款及邮箱关联保留原始账本', async () => {
  const url = process.env.ACCT_TEST_URL;
  if (!url || !process.env.STORE_RUNTIME_PASSWORD) throw new Error('需要隔离数据库');
  const client = postgres(url, { max: 2 }),
    addr = new URL(url);
  addr.username = 'accthub_runtime';
  addr.password = process.env.STORE_RUNTIME_PASSWORD;
  const runtime = postgres(addr.href, { max: 3 }),
    app = createApp(drizzle(runtime));
  const tenant = randomUUID(),
    sku = randomUUID(),
    slug = tenant,
    email = 'test@example.org';
  const call = (path: string, token = '', body?: unknown) =>
    app.request(`/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  const ok = async (path: string, token = '', body?: unknown) => {
    const res = await call(path, token, body);
    const data: unknown = await res.json();
    expect(res.status, `${path}:${res.status}`).toBe(200);
    return data;
  };
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${slug})`;
    await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'游客许可',500,200,4)`;
    expect(await ok(`/guest/policy?slug=${slug}`)).toMatchObject({ enabled: true });
    expect(await ok('/guest/quote', '', { slug, sku })).toMatchObject({ price: '500' });
    const cancelled = randomUUID(),
      reservation = randomUUID();
    await ok('/guest/start', '', { slug, sku, email: 'cancel@example.org', secret: cancelled });
    await ok('/checkout', cancelled, { sku, requestId: reservation, expectedCents: '500' });
    await ok(`/checkout/${reservation}/cancel`, cancelled, {});
    expect(await ok('/guest/receipt', cancelled)).toMatchObject({
      checkout: { state: 'cancelled' },
      orders: [],
    });
    const admin = { tenant, buyer: randomUUID(), role: 'admin' as const };
    await client`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${admin.buyer},'approver@example.org','admin','-')`;
    expect(
      await configureLimit(drizzle(client), admin, {
        version: 0,
        minutes: 60,
        capacity: 0,
        reviewCents: '100',
      })
    ).toBe(true);
    const password = randomUUID();
    for (const action of ['refund', 'claim']) {
      const secret = randomUUID(),
        requestId = randomUUID();
      const cmd = { slug, sku, email, secret, password };
      expect(await ok('/guest/start', '', cmd)).toEqual({ token: secret });
      expect(await ok('/guest/start', '', cmd)).toEqual({ token: secret });
      expect((await call('/auth/me', secret)).status).toBe(401);
      const input = { sku, requestId, expectedCents: '500' };
      expect(await ok('/checkout', secret, input)).toMatchObject({ requestId });
      expect(await ok('/checkout', secret, input)).toMatchObject({ requestId });
      expect((await call('/checkout', secret, { ...input, requestId: randomUUID() })).status).toBe(403);
      expect(await ok('/guest/receipt', secret)).toMatchObject({
        checkout: { requestId, state: 'pending', cents: '500' },
        orders: [],
      });
      const payment = z
        .object({ requestId: z.uuid() })
        .parse(await ok(`/checkout/${requestId}/payments`, secret, { provider: 'alipay', cents: '500' }));
      const [{ buyer }] = await client<
        { buyer: string }[]
      >`select buyer from guest_receipts where tenant=${tenant} and request_id=${requestId}`;
      await drizzle(client).transaction((tx) =>
        receive(tx, 'alipay', {
          tenant,
          buyer,
          id: randomUUID(),
          request_id: payment.requestId,
          cents: '500',
        })
      );
      const {
        orders: [row],
      } = z.object({ orders: z.array(z.object({ id: z.uuid() })) }).parse(await ok('/guest/receipt', secret));
      const id = row.id;
      expect(await ok('/guest/receipt', secret)).toMatchObject({ orders: [{ id, reviewPending: true }] });
      expect((await call(`/orders/${id}/claim`, secret, {})).ok).toBe(false);
      const detail = `/orders/${id}`;
      expect(await ok(detail, secret)).toMatchObject({
        reservedAt: expect.any(String),
        receivedAt: expect.any(String),
        reviewAt: expect.any(String),
        approvedAt: null,
      });
      expect(await approve(drizzle(client), admin, id)).toBe(true);
      expect(await ok(detail, secret)).toMatchObject({ approvedAt: expect.any(String), finishedAt: null });
      expect(await ok('/guest/receipt', secret)).toMatchObject({
        checkout: { state: 'paid' },
        orders: [{ id, reviewPending: false, state: 'reserved' }],
      });
      const recovered = z
        .object({ token: z.uuid() })
        .parse(await ok('/guest/recover', '', { slug, email, password, id }));
      expect((await call('/guest/receipt', secret)).status).toBe(401);
      expect(await ok(`/orders/${id}/${action}`, recovered.token, {})).toMatchObject({
        state: action === 'claim' ? 'claimed' : 'refunded',
      });
      expect(await balance(drizzle(client), tenant, `wallet:${buyer}`)).toBe(0n);
      expect(await ok(detail, recovered.token)).toMatchObject({ finishedAt: expect.any(String) });
      if (action === 'refund')
        expect(await ok('/refunds', recovered.token)).toMatchObject([{ status: 'waiting' }]);
    }
    vi.stubEnv('RESEND_API_KEY', 'test');
    vi.stubEnv('MAIL_FROM', 'mail@example.org');
    const mail = { slug, email, lang: 'zh-CN' };
    const otp = 'f'.repeat(24);
    const send = async () => {
      expect(await ok('/guest/mailbox', '', mail)).toEqual({ ok: true });
      await client`update guest_codes set digest=${createHash('sha256').update(otp).digest('hex')} where tenant=${tenant} and email=${`receipt-code:${email}`}`;
    };
    const accessSchema = z.object({
      access: z.uuid(),
      seconds: z.number(),
      items: z.array(z.object({ buyer: z.uuid(), requestId: z.uuid() })),
    });
    const verify = async () => accessSchema.parse(await ok('/guest/mailbox', '', { ...mail, code: otp }));
    const delayed = randomUUID(),
      delayedId = randomUUID();
    await ok('/guest/start', '', { slug, email, sku, secret: delayed });
    await send();
    await ok('/checkout', delayed, { sku, requestId: delayedId, expectedCents: '500' });
    await ok(`/checkout/${delayedId}/cancel`, delayed, {});
    const other = randomUUID();
    await client`insert into tenants(tenant,slug) values(${other},${other})`;
    expect((await call('/guest/mailbox', '', { ...mail, slug: other, code: otp })).status).toBe(403);
    expect(
      (await call('/guest/mailbox', '', { ...mail, email: 'other@example.org', code: otp })).status
    ).toBe(403);
    const recovered = await verify();
    expect(recovered.seconds).toBeGreaterThan(0);
    expect(recovered.seconds).toBeLessThanOrEqual(900);
    expect(recovered.items).toHaveLength(2);
    expect(recovered.items.some((i) => i.requestId === delayedId)).toBe(false);
    expect(await client`select buyer from accounts where tenant=${tenant} and email=${email}`).toHaveLength(
      0
    );
    expect((await call('/guest/mailbox', '', { ...mail, code: otp })).status).toBe(403);
    const ref = recovered.items[0];
    const grant = `${recovered.access}.${ref.buyer}`;
    expect(await ok('/guest/receipt', grant)).toMatchObject({ requestId: ref.requestId });
    expect((await call('/auth/me', grant)).status).toBe(401);
    const [unrelated] =
      await client`select buyer from guest_receipts where tenant=${tenant} and request_id=${reservation}`;
    expect((await call('/guest/receipt', `${recovered.access}.${unrelated.buyer}`)).status).toBe(401);
    expect(
      await ok('/guest/mailbox', '', { ...mail, access: recovered.access, before: ref.buyer })
    ).toMatchObject({
      items: [recovered.items[1]],
      more: false,
    });
    await client`update guest_codes set expires_at=clock_timestamp()-interval '1 second' where tenant=${tenant} and email=${`receipt-read:${email}`}`;
    expect((await call('/guest/receipt', grant)).status).toBe(401);
    await send();
    const reopened = await verify();
    expect(reopened.items).toHaveLength(3);
    const active = `${reopened.access}.${ref.buyer}`;
    expect(await ok('/guest/receipt', active)).toMatchObject({ requestId: ref.requestId });
    const { token } = z
      .object({ token: z.string() })
      .parse(await ok('/auth/register', '', { slug, email, password: randomUUID() }));
    expect(await ok('/guest/history', token)).toMatchObject({ items: [] });
    await ok('/guest/link', token, { lang: 'zh-CN' });
    const code = 'a'.repeat(24);
    await client`update guest_links set digest=${createHash('sha256').update(code).digest('hex')} where tenant=${tenant}`;
    await ok('/guest/link', token, { lang: 'zh-CN', code });
    expect((await call('/guest/link', token, { lang: 'zh-CN', code })).status).toBe(403);
    expect((await call('/guest/receipt', active)).status).toBe(401);
    expect(await ok('/guest/mailbox', '', { ...mail, access: reopened.access })).toMatchObject({ items: [] });
    await ok('/guest/mailbox', '', { ...mail, access: reopened.access, close: true });
    expect((await call('/guest/mailbox', '', { ...mail, access: reopened.access })).status).toBe(403);
    const { items } = z
      .object({ items: z.array(z.object({ buyer: z.uuid() })) })
      .parse(await ok('/guest/history', token));
    expect(items).toHaveLength(3);
    expect(await ok(`/guest/history?before=${items[0].buyer}`, token)).toMatchObject({
      items: [{ buyer: items[1].buyer }, { buyer: items[2].buyer }],
      more: false,
    });
    expect(await ok(`/guest/history?before=${randomUUID()}`, token)).toMatchObject({
      items: [],
      more: false,
    });
    expect(await ok('/guest/receipt', `${token}.${items[0].buyer}`)).toMatchObject({ email, sku });
  } finally {
    vi.unstubAllEnvs();
    await runtime.end();
    await client.end();
  }
}, 30000);
