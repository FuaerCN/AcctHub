import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { coupon } from '../../packages/contracts/store.ts';
import { allowance, credentials, type SignedIn, session } from '../../packages/identity/index.ts';
import { guestMailbox, mailboxInput } from '../../packages/identity/mailbox.ts';
import {
  createReceipt,
  linkedReceipts,
  linkReceipts,
  receiptActor,
  recoverReceipt,
  shopTenant,
} from '../../packages/identity/receipt.ts';
import { enabled } from '../../packages/mail/index.ts';
import { recordView } from '../../packages/operations/desk-analysis.ts';
import { mappedSlug } from '../../packages/sites/index.ts';
import { getForm } from '../../packages/store/forms.ts';
import { guestOrders, guestTender } from '../../packages/store/guest-orders.ts';
import { guestAllowed } from '../../packages/store/guest-policy.ts';
import type { Actor } from '../../packages/store/index.ts';
import { previewSale } from '../../packages/store/promotions.ts';
import { clientAddress } from './network.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
const purchase = credentials.pick({ slug: true }).extend({ sku: z.uuid().toLowerCase() });
const password = z.string().min(8).max(128);
const email = credentials.shape.email;
const id = z.uuid().toLowerCase();
const start = purchase.extend({ email, secret: z.uuidv4(), password: password.optional() });
const recover = credentials.pick({ slug: true, email: true }).extend({ id, password });
const link = z.strictObject({
  lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']),
  code: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
});
const invalid = { code: 'INVALID' };
const denied = { code: 'FORBIDDEN' };
const limited = { code: 'RATE_LIMITED' };
export function installPublicReceipts(app: App, db: Db) {
  app.use('/api/guest/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  app.get('/api/guest/form', async (c) => {
    const data = purchase.safeParse(c.req.query());
    if (!data.success) return c.json(invalid, 400);
    const { slug, sku } = data.data;
    const tenant = await shopTenant(db, slug);
    if (!tenant || (mappedSlug(c.req.url) ?? slug) !== slug) return c.json(denied, 403);
    return c.json(await getForm(db, tenant, sku));
  });
  app.post('/api/guest/view', async (c) => {
    const data = purchase.strict().safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json(invalid, 400);
    const { slug, sku } = data.data;
    if ((mappedSlug(c.req.url) ?? slug) !== slug) return c.json(denied, 403);
    const tenant = await shopTenant(db, slug);
    if (tenant && (await allowance(db, `product-view:${tenant}:${clientAddress(c.req.raw) ?? 'local'}`, 120)))
      await recordView(db, tenant, sku);
    return c.json({ ok: true });
  });
  app.post('/api/guest/quote', async (c) => {
    const data = purchase
      .extend({ coupon: coupon.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json(invalid, 400);
    const { slug, sku } = data.data;
    const tenant = await shopTenant(db, slug);
    if (!tenant || (mappedSlug(c.req.url) ?? slug) !== slug || !(await guestAllowed(db, tenant, sku)))
      return c.json(denied, 403);
    const sale = await previewSale(db, { tenant, buyer: crypto.randomUUID() }, sku, data.data.coupon);
    return c.json({ price: sale.price, collector: sale.collector, pricing: { discount: sale.discount } });
  });
  app.post('/api/guest/start', async (c) => {
    const data = start.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json(invalid, 400);
    const { slug, sku, secret } = data.data;
    const tenant = await shopTenant(db, slug);
    if (!tenant || (mappedSlug(c.req.url) ?? slug) !== slug || !(await guestAllowed(db, tenant, sku)))
      return c.json(denied, 403);
    if (
      !(await allowance(db, `receipt:${tenant}:${clientAddress(c.req.raw) ?? 'local'}`, 30)) ||
      !(await allowance(db, `receipt:${tenant}:${data.data.email}`, 10))
    )
      return c.json(limited, 429);
    return (await createReceipt(db, tenant, data.data)) ? c.json({ token: secret }) : c.json(denied, 403);
  });
  app.post('/api/guest/mailbox', async (c) => {
    const input = mailboxInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json(invalid, 400);
    const { slug } = input.data;
    if (!enabled() || (mappedSlug(c.req.url) ?? slug) !== slug) return c.json(denied, 403);
    const tenant = await shopTenant(db, slug);
    if (!tenant) return c.json(denied, 403);
    const result = await guestMailbox(db, tenant, input.data, clientAddress(c.req.raw) ?? 'local');
    if (result === 'limited') return c.json(limited, 429);
    return result ? c.json(result) : c.json(denied, 403);
  });
  app.post('/api/guest/recover', async (c) => {
    const data = recover.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json(invalid, 400);
    const { slug, email, id, password } = data.data;
    if (
      !(await allowance(db, `receipt-recover:${id}`, 6)) ||
      !(await allowance(db, `receipt-ip:${clientAddress(c.req.raw) ?? 'local'}`, 20))
    )
      return c.json(limited, 429);
    const tenant = await shopTenant(db, slug);
    const result =
      tenant &&
      (mappedSlug(c.req.url) ?? slug) === slug &&
      (await recoverReceipt(db, tenant, email, id, password));
    return result ? c.json(result) : c.json(denied, 403);
  });
}

export function installReceipts(app: App, db: Db) {
  app.get('/api/guest/receipt', async (c) => {
    const actor = c.get('actor');
    if (!actor.receiptSku) return c.json(denied, 403);
    return c.json(await guestOrders(db, actor));
  });
  app.get('/api/guest/history', async (c) => {
    const actor = c.get('actor') as SignedIn;
    const cursor = z.uuid().optional().safeParse(c.req.query('before'));
    if (!cursor.success) return c.json(invalid, 400);
    const items = await linkedReceipts(db, actor, cursor.data);
    return c.json({ enabled: enabled(), items: items.slice(0, 50), more: items.length > 50 });
  });
  app.post('/api/guest/link', async (c) => {
    const data = link.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json(invalid, 400);
    const actor = c.get('actor') as SignedIn;
    if (!enabled() || actor.guest) return c.json(denied, 403);
    const { lang, code } = data.data;
    if (
      !(await allowance(db, `receipt-link:${actor.buyer}:${code ? 'verify' : 'send'}`, code ? 6 : 2)) ||
      !(await allowance(db, 'mail:global', 120))
    )
      return c.json(limited, 429);
    return (await linkReceipts(db, actor, lang, code)) ? c.json({ ok: true }) : c.json(denied, 403);
  });
}

// 游客凭证与会员会话使用不同格式，只放行该笔交易需要的路径。
export async function scopedReceipt(
  db: Db,
  token: string,
  method: string,
  path: string,
  body: () => Promise<unknown>
) {
  const parts = token.split('.');
  const last = id.safeParse(parts.at(-1));
  if (!last.success || parts.length > 2) return;
  const owner =
    parts.length === 2 && /^[a-f0-9]{64}$/.test(parts[0]) ? await session(db, parts[0]) : undefined;
  const recovered = parts.length === 2 && z.uuidv4().safeParse(parts[0]).success;
  if (parts.length === 2 && !owner && !recovered) return;
  const a = await receiptActor(db, recovered ? token : last.data, owner);
  if (!a) return;
  const target = path.slice('/api/'.length);
  if (
    method === 'GET' &&
    /^(guest\/receipt|orders\/[\da-f-]+(\/(card|partial-refunds))?|checkout(\/(intents\/[\da-f-]+|results|methods))?|assets|topups|epay|alipay|usdt|refunds|support(\/tickets(\/\d+)?)?)$/.test(
      target
    )
  )
    return a;
  if (method !== 'POST') return;
  if (
    /^(orders\/[\da-f-]+\/(claim|refund)|assets\/[\da-f-]+\/(license|download)|checkout(\/[\da-f-]+\/(payments|cancel))?|usdt\/proof|(topups|epay|alipay)\/[\da-f-]+\/check|support\/tickets(\/\d+)?)$/.test(
      target
    )
  )
    return a;
  if (/^(topups|epay|alipay|usdt\/quote)$/.test(target)) {
    const cmd = z
      .object({
        requestId: id,
        cents: z.string(),
        network: z.string().optional(),
        channel: z.string().optional(),
      })
      .safeParse(await body());
    if (cmd.success && (await guestTender(db, a, target, cmd.data))) return a;
  }
}
