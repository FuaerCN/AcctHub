import { resolveTxt } from 'node:dns/promises';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Hono } from 'hono';
import { z } from 'zod';
import { merchants } from '../../packages/alipay/gateway.ts';
import type { Registration } from '../../packages/branches/collection.ts';
import { collectionInput, collectionSettings, setCollector } from '../../packages/branches/collection.ts';
import { assignPlan, feeInput, feeSettings, planInput, saveFee } from '../../packages/branches/fees.ts';
import {
  bind,
  changeDomain,
  changePayment,
  controlAgent,
  controlInput,
  domainInput,
  domains,
  operation,
  paymentState,
  permissions,
  plugin,
  policyPatch,
  readPolicy,
  resolveDomain,
  writePolicy,
} from '../../packages/branches/governance.ts';
import { gateways as epay } from '../../packages/epay/index.ts';
import { allowance } from '../../packages/identity/index.ts';
import { gateways as stripe } from '../../packages/payments/index.ts';
import { mappedSlug, onDomain } from '../../packages/sites/index.ts';
import type { Actor } from '../../packages/store/index.ts';
import { SupportError } from '../../packages/support/index.ts';
import { escalate } from '../../packages/support/tickets.ts';
import { networks } from '../../packages/usdt/index.ts';

type App = Hono<{ Variables: { actor: Actor } }>;
export function installGovernanceGate(app: App, platform: Db, _db: Db) {
  app.use('/api/*', async (c, next) => {
    const origin = process.env.STORE_ORIGIN;
    const { hostname } = new URL(c.req.url);
    if (!origin || !URL.canParse(origin) || hostname === new URL(origin).hostname || mappedSlug(c.req.url))
      return next();
    const host = hostname.toLowerCase().replace(/\.$/, '');
    const slug = await resolveDomain(platform, host);
    if (slug === null) return c.json({ code: 'NOT_FOUND' }, 404);
    if (slug) return onDomain(host, slug, next);
    return next();
  });
}
function installed(tenant: string) {
  return {
    stripe: stripe().some((g) => g.tenant === tenant),
    epay: epay().some((g) => g.tenant === tenant && g.active && !g.platform),
    alipay_f2f: merchants().some((g) => g.tenant === tenant && g.active && !g.platform),
    usdt_trc20: !!networks().length,
  };
}
const names = { stripe: 'Stripe', epay: 'Epay', alipay_f2f: 'Alipay', usdt_trc20: 'USDT' };
const ids: Record<string, string> = {
  topups: 'stripe',
  stripe: 'stripe',
  epay: 'epay',
  alipay: 'alipay_f2f',
  usdt: 'usdt_trc20',
};
export function installGovernance(
  app: App,
  platform: Db,
  db: Db,
  lookup = resolveTxt,
  registrations?: Registration[]
) {
  const registry = registrations ?? [
    ...merchants().map(({ tenant, merchant, platform, active }) => ({
      tenant,
      merchant,
      platform,
      active,
      provider: 'alipay' as const,
    })),
    ...epay().map(({ tenant, merchant, platform, active }) => ({
      tenant,
      merchant,
      platform,
      active,
      provider: 'epay' as const,
    })),
  ];
  app.get('/api/branches/collection', async (c) =>
    c.json(await collectionSettings(db, platform, c.get('actor'), registry))
  );
  app.post('/api/branches/collection', async (c) => {
    const v = collectionInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await setCollector(db, platform, c.get('actor'), v.data, registry));
  });
  app.get('/api/branches/fees', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await feeSettings(db, platform, a.tenant));
  });
  app.post('/api/branches/fees', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const v = feeInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await saveFee(db, platform, a, v.data));
  });
  app.post('/api/branches/plan', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const v = planInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await assignPlan(db, a, v.data));
  });
  app.post('/api/branches/escalate', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const input = z
      .strictObject({
        slug: domainInput.shape.slug,
        id: z.int().positive(),
        note: z.string().trim().max(1500).default(''),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'INVALID' }, 400);
    try {
      return c.json(await escalate(platform, a, input.data.slug, input.data.id, input.data.note));
    } catch (e) {
      if (e instanceof SupportError)
        return c.json({ code: e.message }, e.message === 'NOT_FOUND' ? 404 : 409);
      throw e;
    }
  });
  app.get('/api/branches/policy', async (c) => {
    const a = c.get('actor');
    return a.role === 'admin' ? c.json(await readPolicy(db, a.tenant)) : c.json({ code: 'FORBIDDEN' }, 403);
  });
  app.post('/api/branches/policy', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    const v = policyPatch.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await writePolicy(db, a, v.data));
  });
  app.get('/api/branches/domains', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent' && a.role !== 'admin') return c.json({ code: 'FORBIDDEN' }, 403);
    const slug = domainInput.shape.slug.optional().safeParse(c.req.query('slug'));
    if (!slug.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await domains(db, a, slug.data));
  });
  app.post('/api/branches/domains', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    if (!process.env.STORE_ORIGIN) return c.json({ code: 'UNAVAILABLE' }, 409);
    const v = domainInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await bind(db, a, v.data));
  });
  app.post('/api/branches/domains/:id', async (c) => {
    const a = c.get('actor');
    const id = z.coerce.number().int().positive().max(2147483647).safeParse(c.req.param('id'));
    const v = operation.safeParse(await c.req.json().catch(() => null));
    if (!v.success || !id.success) return c.json({ code: 'INVALID' }, 400);
    if (a.role !== 'admin' && a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    if (!(await allowance(db, `domain:${a.tenant}:${a.buyer}`, 30)))
      return c.json({ code: 'RATE_LIMITED' }, 429);
    try {
      return c.json(await changeDomain(db, a, id.data, v.data, lookup));
    } catch (error) {
      if (
        error instanceof Error &&
        error.cause instanceof Error &&
        'code' in error.cause &&
        error.cause.code === '23505'
      )
        return c.json({ code: 'CONFLICT' }, 409);
      throw error;
    }
  });
  app.post('/api/branches/controls', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' && a.role !== 'agent') return c.json({ code: 'FORBIDDEN' }, 403);
    const v = controlInput.safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    return c.json(await controlAgent(db, a, v.data));
  });
  app.get('/api/branches/plugins', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || a.duty) return c.json({ code: 'FORBIDDEN' }, 403);
    if (!(await permissions(platform, a.tenant)).payments) return c.json({ plugins: [] });
    const setup = installed(a.tenant);
    const rows = await paymentState(db, a.tenant);
    return c.json({
      plugins: plugin.options.map((id) => {
        const row = rows.find((r) => r.provider === id);
        return {
          id,
          name: names[id],
          description: '',
          enabled: Number(setup[id] && row?.enabled !== false),
          config_json: '{}',
          secrets_configured: { configured: setup[id] },
          updated_at: row?.updated_at ?? '',
        };
      }),
    });
  });
  app.post('/api/branches/plugins', async (c) => {
    const a = c.get('actor');
    if (a.role !== 'admin' || !(await permissions(platform, a.tenant)).payments)
      return c.json({ code: 'FORBIDDEN' }, 403);
    const v = z
      .strictObject({ provider: plugin, enabled: z.boolean() })
      .safeParse(await c.req.json().catch(() => null));
    if (!v.success) return c.json({ code: 'INVALID' }, 400);
    if (v.data.enabled && !installed(a.tenant)[v.data.provider]) return c.json({ code: 'UNAVAILABLE' }, 409);
    return c.json(await changePayment(db, a, v.data.provider, v.data.enabled));
  });
  // 只拦截新交易，仍允许查询、回调、核销和退款。
  app.use('/api/*', async (c, next) => {
    const path = c.req.path;
    const a = c.get('actor');
    if (
      c.req.method === 'POST' &&
      (path === '/api/manage/products' || path === '/api/offers') &&
      !(await permissions(platform, a.tenant)).products
    )
      return c.json({ code: 'FORBIDDEN' }, 403);
    const creation = path.match(/^\/api\/(topups|alipay|epay|usdt\/quote)$/);
    const listing = c.req.method === 'GET' && path.match(/^\/api\/(topups|alipay|epay|usdt)$/);
    let provider = creation?.[1].split('/')[0] ?? (listing ? listing[1] : undefined);
    if (c.req.method === 'POST' && /^\/api\/checkout\/[^/]+\/payments$/.test(path)) {
      const payment = z.object({ provider: z.string() }).safeParse(await c.req.json().catch(() => null));
      if (payment.success) provider = payment.data.provider;
    }
    if (provider && Object.hasOwn(ids, provider)) {
      const allowed =
        (await permissions(platform, a.tenant)).payments &&
        !(await paymentState(db, a.tenant)).some((p) => p.provider === ids[provider] && !p.enabled);
      if (!allowed && c.req.method === 'POST') return c.json({ code: 'FORBIDDEN' }, 403);
      if (!allowed && listing) {
        await next();
        if (c.res.ok) {
          const data = (await c.res.json()) as Record<string, unknown>;
          c.res = c.json({ ...data, ...(provider === 'usdt' ? { networks: [] } : { enabled: false }) });
        }
        return;
      }
    }
    await next();
  });
}
