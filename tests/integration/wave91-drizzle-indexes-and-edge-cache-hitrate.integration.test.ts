import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agents, agentTiers, helpArticles, users } from '../../worker/db/schema/index';
import { hashPassword } from '../../worker/infra/auth-crypto';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
} from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';
import { seedWave42MultiTenantStorefront } from './helpers/wave42-eqp-cases';

const baselineSqlPath = resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql');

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

function explain(db: DatabaseSync, sqlText: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

describe('Wave 91：总控概览/分站帮助覆盖与表达式排序索引 + 发信配置/站点偏好/多级折率边缘缓存精准失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W91-1] 7 条总控概览与分站继承帮助中心热查询命中纯覆盖索引或表达式排序索引（0 全表堆 SCAN / 0 TEMP B-TREE）', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const coveringCases: Array<[string, string, string]> = [
        [
          'orders_main_gmv_covering',
          "SELECT count(*), COALESCE(SUM(CASE WHEN status IN ('paid', 'delivered') THEN total_amount ELSE 0 END), 0) FROM orders WHERE product_owner_agent_id = 0",
          'COVERING INDEX idx_orders_owner_status_amt',
        ],
        [
          'orders_upstream_exceptions_covering',
          "SELECT count(*) FROM orders WHERE status IN ('upstream_pending', 'fulfillment_failed')",
          'COVERING INDEX idx_orders_status',
        ],
        [
          'restock_waiting_chunk_covering',
          "SELECT product_id, count(*) FROM restock_subscriptions WHERE product_id IN (1, 2, 3) AND status = 'waiting' GROUP BY product_id",
          'COVERING INDEX idx_restock_prod_status',
        ],
        [
          'tenant_domains_chunk_covering',
          'SELECT id, agent_id, hostname, status, is_primary FROM tenant_domains WHERE agent_id IN (1, 2, 3) ORDER BY agent_id ASC, is_primary DESC, id ASC',
          'COVERING INDEX idx_tenant_domains_agent_primary_cover',
        ],
      ];

      for (const [name, q, expectedIdx] of coveringCases) {
        const plan = explain(db, q);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        expect(plan, `[${name}] no SCAN`).not.toMatch(/\bSCAN\b/);
        expect(plan, `[${name}] no TEMP B-TREE`).not.toContain('TEMP B-TREE');
      }

      const helpPlan = explain(
        db,
        'SELECT * FROM help_articles WHERE is_active = 1 AND owner_agent_id IN (42, 0) ORDER BY owner_agent_id DESC, sort_order ASC, id ASC'
      );
      expect(helpPlan).toContain('idx_help_articles_active_owner_sort');
      expect(helpPlan).not.toMatch(/\bSCAN\b/);
      expect(helpPlan).not.toContain('TEMP B-TREE');

      const withdrawalsPlan = explain(
        db,
        "SELECT * FROM agent_withdrawals LEFT JOIN agents ON agents.id = agent_withdrawals.agent_id LEFT JOIN users ON users.id = agent_withdrawals.user_id ORDER BY (CASE WHEN agent_withdrawals.status = 'pending' THEN 0 ELSE 1 END) ASC, agent_withdrawals.id DESC LIMIT 100"
      );
      expect(withdrawalsPlan).toContain('idx_withdrawals_pending_prio_id');
      expect(withdrawalsPlan).not.toContain('TEMP B-TREE');

      const ticketsPlan = explain(
        db,
        "SELECT * FROM support_tickets LEFT JOIN agents ON agents.id = support_tickets.site_agent_id ORDER BY (CASE WHEN support_tickets.status = 'open' OR support_tickets.status = 'escalated' THEN 0 ELSE 1 END) ASC, support_tickets.updated_at DESC, support_tickets.id DESC LIMIT 100"
      );
      expect(ticketsPlan).toContain('idx_tickets_open_prio_updated');
      expect(ticketsPlan).not.toContain('TEMP B-TREE');
    } finally {
      db.close();
    }
  });

  it('[W91-2] 发信配置、发信测试与单代理治理路径实现最小粒度边缘缓存失效映射', () => {
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/mail-test', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/mail-test', 42)).toBeNull();

    expect(resolveEdgeCacheInvalidationForPath('/api/admin/mail-config', null)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 0,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/mail-config', 42)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 42,
    });

    expect(resolveEdgeCacheInvalidationForPath('/api/admin/agents/42', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
      tenantAgentId: 42,
    });
  });

  it('[W91-3] 主站发信配置、分站偏好设置与多级下级调级均精准刷新目标命名空间并保持其余边缘缓存 100% HIT', async () => {
    installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const { agentA } = await seedWave42MultiTenantStorefront(ctx);
      await ctx.db.insert(helpArticles).values([
        { ownerAgentId: 0, category: '通用', title: '平台通用指南', content: '内容 A', isActive: 1 },
        {
          ownerAgentId: agentA.id,
          category: '本店',
          title: 'Alpha 专属指南',
          content: '内容 B',
          isActive: 1,
        },
      ]);

      // 为 Alpha 创建一级下级等级（0.85 折）及直属下级 Charlie 分站
      const [subTier] = await ctx.db
        .insert(agentTiers)
        .values({
          ownerAgentId: agentA.id,
          code: 'alpha_sub_v1',
          name: 'Alpha 直属银牌',
          levelRank: 1,
          minRecharge: 50,
          discountRate: 0.85,
        })
        .returning();
      const [higherSubTier] = await ctx.db
        .insert(agentTiers)
        .values({
          ownerAgentId: agentA.id,
          code: 'alpha_sub_strict',
          name: 'Alpha 调高底线档',
          levelRank: 2,
          minRecharge: 100,
          discountRate: 0.92,
        })
        .returning();

      const pwdHash = await hashPassword('Wave91Pass!123');
      const [userC, userD] = await ctx.db
        .insert(users)
        .values([
          { email: 'charlie@example.test', displayName: 'Charlie', passwordHash: pwdHash, role: 'agent' },
          { email: 'delta@example.test', displayName: 'Delta', passwordHash: pwdHash, role: 'agent' },
        ])
        .returning();
      const [agentC] = await ctx.db
        .insert(agents)
        .values({
          userId: userC.id,
          parentAgentId: agentA.id,
          depth: 2,
          ancestorPath: `/${agentA.id}/`,
          slug: 'charlie',
          brandName: 'Charlie Store',
          apiKey: 'ak_charlie_wave91',
          tierId: subTier.id,
          status: 'active',
        })
        .returning();
      const [charlieSubTier] = await ctx.db
        .insert(agentTiers)
        .values({
          ownerAgentId: agentC.id,
          code: 'charlie_grand_v1',
          name: 'Charlie 孙级档',
          levelRank: 1,
          minRecharge: 20,
          discountRate: 0.88,
        })
        .returning();
      await ctx.db.insert(agents).values({
        userId: userD.id,
        parentAgentId: agentC.id,
        depth: 3,
        ancestorPath: `/${agentA.id}/${agentC.id}/`,
        slug: 'delta',
        brandName: 'Delta Store',
        apiKey: 'ak_delta_wave91',
        tierId: charlieSubTier.id,
        status: 'active',
      });

      const cacheHeader = async (url: string) => {
        const res = await ctx.request(url);
        expect(res.status).toBe(200);
        return res.headers.get('X-Edge-Cache');
      };

      // 预热主站、Alpha、Bravo、Charlie、Delta 缓存
      for (const host of [
        'shop.example.com',
        'alpha.shop.example.com',
        'bravo.shop.example.com',
        'charlie.shop.example.com',
        'delta.shop.example.com',
      ]) {
        expect(await cacheHeader(`https://${host}/api/storefront/bootstrap`)).toBe('MISS');
        expect(await cacheHeader(`https://${host}/api/storefront/products`)).toBe('MISS');
        expect(await cacheHeader(`https://${host}/api/storefront/help`)).toBe('MISS');
      }

      // 1) 主站 PUT /api/admin/mail-config 仅刷新主站 bootstrap，零波及主站 catalog/help 与任何分站
      const adminAuth = await ctx.adminHeaders();
      const saveMail = await ctx.jsonRequest('https://shop.example.com/api/admin/mail-config', {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({
          enabled: true,
          auto_send_order: true,
          provider: 'resend',
          from_name: 'AcctHub Mail',
          from_email: 'noreply@shop.example.com',
          api_key: 're_wave91_key',
        }),
      });
      expect(saveMail.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://shop.example.com/api/storefront/help')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('HIT');

      // 2) Alpha 店主认证后在自身分站域名修改 show_api_docs：仅刷新 Alpha bootstrap，catalog 与 help 均保持 HIT
      const loginAlphaMain = await ctx.jsonRequest<{ token: string }>(
        'https://shop.example.com/api/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email: 'agent-a@example.test', password: 'Wave42Pass!123' }),
        }
      );
      expect(loginAlphaMain.status).toBe(200);
      const alphaAgentAuth = { Authorization: `Bearer ${loginAlphaMain.data.token}` };

      const updDocsOnly = await ctx.jsonRequest('https://alpha.shop.example.com/api/agent/site-settings', {
        method: 'PUT',
        headers: alphaAgentAuth,
        body: JSON.stringify({ show_api_docs: false }),
      });
      expect(updDocsOnly.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/help')).toBe('HIT');

      // 切换 inherit_platform_help 时刷新 Alpha bootstrap + help，但 catalog 依然 100% HIT
      const updHelpInherit = await ctx.jsonRequest('https://alpha.shop.example.com/api/agent/site-settings', {
        method: 'PUT',
        headers: alphaAgentAuth,
        body: JSON.stringify({ inherit_platform_help: false }),
      });
      expect(updHelpInherit.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/help')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');

      // 3) Alpha 将直属下级 Charlie 调整至 0.92 折等级，级联抬升 Charlie 孙级档（0.88 -> 0.92）：
      //    Charlie bootstrap+catalog 刷新，孙级 Delta catalog 同步刷新，全部分站 help 与无关分站 Bravo 100% HIT
      const liftDownline = await ctx.jsonRequest(
        `https://alpha.shop.example.com/api/agent/downlines/${agentC.id}`,
        {
          method: 'PUT',
          headers: alphaAgentAuth,
          body: JSON.stringify({ tier_id: higherSubTier.id }),
        }
      );
      expect(liftDownline.status).toBe(200);
      expect(await cacheHeader('https://charlie.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://charlie.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://charlie.shop.example.com/api/storefront/help')).toBe('HIT');
      expect(await cacheHeader('https://delta.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://delta.shop.example.com/api/storefront/help')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/products')).toBe('HIT');

      // 4) 总控 PUT /api/admin/agents/:id 仅刷新目标代理 bootstrap+catalog，保留该代理 help 100% HIT
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/help')).toBe('HIT');

      const adminUpdAlpha = await ctx.jsonRequest(`https://shop.example.com/api/admin/agents/${agentA.id}`, {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ markup_percent: 18 }),
      });
      expect(adminUpdAlpha.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/help')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/bootstrap')).toBe('HIT');
    } finally {
      ctx.close();
    }
  });
});
