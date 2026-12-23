import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agents, agentTiers, tenantDomains, users } from '../../worker/db/schema/index';
import { resetEdgeCacheInFlightForTest } from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';

const baselineSqlPath = resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql');

function explain(db: DatabaseSync, sqlText: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
    delete: vi.fn(async (req: Request) => store.delete(req.url)),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 123：发卡履约/质保换卡/上游轮询/上游选品 5 条核心热查询零 TEMP B-TREE 升级 + 分站域名校验零误失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W123-1] 5 条高频热查询全部精准命中部分/覆盖/表达式索引，彻底消除 TEMP B-TREE 与冗余回表', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const cases: Array<[string, string, string, boolean]> = [
        [
          'listCandidateAvailableCards',
          "SELECT id, card_content, is_loop FROM product_cards WHERE owner_agent_id = 0 AND product_id = 1 AND spec_id = 'default' AND status = 'available' ORDER BY is_loop ASC, CASE WHEN trim(public_label) = '' AND select_fee <= 0 THEN 0 WHEN trim(public_label) = '' THEN 1 ELSE 2 END, id ASC LIMIT 5",
          'idx_cards_avail_deliver_prio',
          false,
        ],
        [
          'replacement_local_card',
          "SELECT id, card_content FROM product_cards WHERE owner_agent_id = 0 AND product_id = 1 AND spec_id = 'default' AND status = 'available' AND is_loop = 0 ORDER BY CASE WHEN trim(public_label) = '' THEN 0 ELSE 1 END, id ASC LIMIT 1",
          'idx_cards_avail_replace_prio',
          false,
        ],
        [
          'up_orders_poll_pending',
          "SELECT id, updated_at FROM upstream_orders WHERE status = 'pending' AND retry_count < 30 ORDER BY updated_at ASC, id ASC LIMIT 25",
          'COVERING INDEX idx_up_orders_poll',
          true,
        ],
        [
          'up_orders_poll_timeout_unknown',
          "SELECT id, updated_at FROM upstream_orders WHERE status = 'timeout_unknown' AND retry_count < 30 ORDER BY updated_at ASC, id ASC LIMIT 25",
          'COVERING INDEX idx_up_orders_poll',
          true,
        ],
        [
          'upstream_items_collect_order',
          "SELECT upstream_items.id FROM upstream_items LEFT JOIN products ON products.id = upstream_items.local_product_id WHERE upstream_items.source_id = 1 ORDER BY CASE upstream_items.collect_status WHEN 'collected' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, upstream_items.id ASC",
          'idx_upstream_items_source_collect_id',
          false,
        ],
      ];

      for (const [name, sqlText, expectedIdx, requireCovering] of cases) {
        const plan = explain(db, sqlText);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        expect(plan, `[${name}] should not SCAN: ${plan}`).not.toContain('SCAN ');
        expect(plan, `[${name}] should not use TEMP B-TREE: ${plan}`).not.toContain('TEMP B-TREE');
        if (requireCovering) {
          expect(plan, `[${name}] require covering index: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }
  });

  it('[W123-2] POST /api/agent/domains/:id/verify 在域名未激活（TXT 未就绪）时跳过外层误失效，分站 bootstrap 边缘缓存保持 HIT', async () => {
    installMemoryEdgeCache();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ Answer: [] }), { status: 200 }))
    );

    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const regRes = await ctx.request('https://shop.example.com/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'agent-w123@example.com',
          password: 'AgentW123#Pass',
          display_name: 'Agent W123',
        }),
      });
      expect(regRes.status).toBe(200);
      const regBody = (await regRes.json()) as { token: string; user: { id: number } };
      const agentAuth = { Authorization: `Bearer ${regBody.token}` };

      let [tierRow] = await ctx.db
        .select({ id: agentTiers.id })
        .from(agentTiers)
        .orderBy(asc(agentTiers.id))
        .limit(1);
      if (!tierRow) {
        [tierRow] = await ctx.db
          .insert(agentTiers)
          .values({
            code: 'w123_tier',
            name: 'W123 Tier',
            minRecharge: 0,
            discountRate: 0.9,
            levelRank: 1,
          })
          .returning({ id: agentTiers.id });
      }
      await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, regBody.user.id));
      const [createdAgent] = await ctx.db
        .insert(agents)
        .values({
          userId: regBody.user.id,
          slug: 'w123shop',
          brandName: 'W123 Shop',
          tierId: tierRow.id,
          status: 'active',
          apiKey: 'ak_w123_test_key',
        })
        .returning({ id: agents.id });
      await ctx.db.insert(tenantDomains).values({
        agentId: createdAgent.id,
        hostname: 'w123shop.example.org',
        status: 'active',
        isPrimary: 1,
        verificationToken: 'tok-active-w123',
      });
      const [createdDomain] = await ctx.db
        .insert(tenantDomains)
        .values({
          agentId: createdAgent.id,
          hostname: 'custom-w123.example.org',
          status: 'pending_dns',
          isPrimary: 0,
          verificationToken: 'tok-w123',
        })
        .returning({ id: tenantDomains.id });

      const b1 = await ctx.request('https://w123shop.example.org/api/storefront/bootstrap');
      expect(b1.status).toBe(200);
      expect(b1.headers.get('X-Edge-Cache')).toBe('MISS');

      const b2 = await ctx.request('https://w123shop.example.org/api/storefront/bootstrap');
      expect(b2.status).toBe(200);
      expect(b2.headers.get('X-Edge-Cache')).toBe('HIT');

      const verifyRes = await ctx.request(
        `https://w123shop.example.org/api/agent/domains/${createdDomain.id}/verify`,
        {
          method: 'POST',
          headers: agentAuth,
        }
      );
      expect(verifyRes.status).toBe(200);
      const verifyBody = (await verifyRes.json()) as { status?: string; dns_verified?: boolean };
      expect(verifyBody.status).toBe('pending_review');
      expect(verifyBody.dns_verified).toBe(false);

      // 未激活域名校验不应误失效该分站 bootstrap 缓存
      const b3 = await ctx.request('https://w123shop.example.org/api/storefront/bootstrap');
      expect(b3.status).toBe(200);
      expect(b3.headers.get('X-Edge-Cache')).toBe('HIT');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      ctx.close();
    }
  });
});
