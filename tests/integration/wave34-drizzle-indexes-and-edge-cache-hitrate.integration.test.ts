import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  paymentPlugins,
  productCards,
  products,
  siteSettings,
} from '../../worker/db/schema/index';
import { loadTenantBootstrapSettingsRepo } from '../../worker/domains/tenant/tenant-settings.repo';
import {
  bumpEdgeCacheVersion,
  EDGE_CACHE_SKIP_INVALIDATION_HEADER,
  resetEdgeCacheInFlightForTest,
  resetRateLimitBucketsForTest,
  resolveEdgeCacheInvalidationForPath,
} from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    }),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 34：Drizzle 24 组表达式/部分/复合索引全覆盖与边缘缓存键规范化/防惊群精准失效集成验证', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('1. 24 条租户路由/商城首屏/风控黑名单/Cron 补偿/财务流水热查询全部命中索引，零 SCAN 且零 TEMP B-TREE', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }

      const cases: Array<{
        name: string;
        sql: string;
        expectedIndex: string;
        requireCovering?: boolean;
      }> = [
        {
          name: 'tenant:findTenantDomainByHost_lower_expr',
          sql: 'SELECT d.id, a.id FROM tenant_domains d LEFT JOIN agents a ON a.id = d.agent_id WHERE lower(d.hostname) = ? LIMIT 1',
          expectedIndex: 'idx_tenant_domains_hostname_lower',
        },
        {
          name: 'tenant:findTenantBySlug_lower_expr',
          sql: 'SELECT a.id FROM agents a WHERE lower(a.slug) = ? LIMIT 1',
          expectedIndex: 'idx_agents_slug_lower',
          requireCovering: true,
        },
        {
          name: 'tenant:listAdminDomains_status_id',
          sql: 'SELECT d.id FROM tenant_domains d INNER JOIN agents a ON a.id = d.agent_id WHERE d.status = ? ORDER BY d.id DESC LIMIT 200',
          expectedIndex: 'idx_tenant_domains_status_id',
        },
        {
          name: 'tenant:listAgentDomains_primary_desc_id_desc',
          sql: 'SELECT * FROM tenant_domains WHERE agent_id = ? ORDER BY is_primary DESC, id DESC',
          expectedIndex: 'idx_tenant_domains_agent_primary_id',
        },
        {
          name: 'tenant:workbench_primary_domain_subquery',
          sql: "SELECT hostname FROM tenant_domains WHERE agent_id = ? AND status = 'active' ORDER BY is_primary DESC, id ASC LIMIT 1",
          expectedIndex: 'idx_tenant_domains_agent_status',
        },
        {
          name: 'storefront:category_groups_active_sorted',
          sql: 'SELECT * FROM category_groups WHERE is_active = 1 ORDER BY sort_order ASC, id ASC',
          expectedIndex: 'idx_category_groups_active_sort',
        },
        {
          name: 'storefront:categories_active_sorted',
          sql: 'SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order ASC, id ASC',
          expectedIndex: 'idx_categories_active_sort',
        },
        {
          name: 'storefront:findCategoryIdBySlug_covering',
          sql: 'SELECT id FROM categories WHERE slug = ? LIMIT 1',
          expectedIndex: 'idx_categories_slug',
          requireCovering: true,
        },
        {
          name: 'storefront:announcements_active_pinned_desc',
          sql: "SELECT * FROM announcements WHERE is_active = 1 AND owner_agent_id = ? AND audience = 'storefront' ORDER BY is_pinned DESC, id DESC",
          expectedIndex: 'idx_announcements_owner_aud',
        },
        {
          name: 'storefront:products_default_sort_sales_desc',
          sql: 'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id = 0 ORDER BY sort_order ASC, sales_count DESC, id ASC',
          expectedIndex: 'idx_products_owner_active',
        },
        {
          name: 'storefront:products_category_sort_sales_desc',
          sql: 'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id = 0 AND category_id = ? ORDER BY sort_order ASC, sales_count DESC, id ASC',
          expectedIndex: 'idx_products_owner_cat_sort',
        },
        {
          name: 'storefront:products_featured_landing_sort',
          sql: 'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id = 0 AND is_featured = 1 ORDER BY sort_order ASC, sales_count DESC, id ASC',
          expectedIndex: 'idx_products_owner_feat_sort',
        },
        {
          name: 'storefront:products_concierge_sales_only',
          sql: 'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id = 0 ORDER BY sales_count DESC',
          expectedIndex: 'idx_products_owner_sales',
        },
        {
          name: 'auth:isEmailBlacklisted_cross_site_covering',
          sql: "SELECT id FROM users WHERE lower(email) = ? AND status = 'blacklisted' LIMIT 1",
          expectedIndex: 'idx_users_status_email_lower',
          requireCovering: true,
        },
        {
          name: 'auth:revoke_password_reset_codes_by_user',
          sql: 'DELETE FROM password_reset_codes WHERE user_id = ? AND used_at IS NULL',
          expectedIndex: 'idx_pwd_reset_user_unused',
        },
        {
          name: 'orders:admin_search_by_payment_method_id_desc',
          sql: 'SELECT * FROM orders WHERE payment_method = ? ORDER BY id DESC LIMIT 20',
          expectedIndex: 'idx_orders_payment_method_id',
        },
        {
          name: 'orders:count_by_product_id_covering',
          sql: 'SELECT count(*) FROM orders WHERE product_id = ?',
          expectedIndex: 'idx_orders_product_id',
          requireCovering: true,
        },
        {
          name: 'payment:cron_recoverable_paid_intents_partial',
          sql: "SELECT * FROM payment_intents WHERE status = 'paid' AND fulfill_status <> 'done' AND (fulfill_status IN ('pending', 'failed') OR (fulfill_status = 'processing' AND (fulfill_lease_until IS NULL OR fulfill_lease_until <= datetime('now')))) ORDER BY id ASC LIMIT 30",
          expectedIndex: 'idx_payment_intents_recoverable',
        },
        {
          name: 'finance:cashflows_wallet_recharge_intents',
          sql: "SELECT * FROM payment_intents WHERE biz_type = 'wallet_recharge' AND payment_owner_agent_id = 0 ORDER BY id DESC LIMIT 100",
          expectedIndex: 'idx_payment_intents_biz_owner_id',
        },
        {
          name: 'finance:cashflows_used_cdks_sorted',
          sql: "SELECT * FROM recharge_cdks WHERE status = 'used' ORDER BY used_at DESC LIMIT 100",
          expectedIndex: 'idx_cdks_status',
        },
        {
          name: 'finance:commission_upgrade_shares_by_source',
          sql: "SELECT id, source_agent_id, amount, created_at FROM commission_ledger WHERE reward_type = 'tier_upgrade_fee' AND source_agent_id = ? ORDER BY id DESC LIMIT 300",
          expectedIndex: 'idx_commission_reward_source_id',
        },
        {
          name: 'audit:queryAdminAuditLogs_by_target_type',
          sql: "SELECT * FROM admin_audit_logs WHERE created_at >= datetime('now', '-30 days') AND target_type = ? ORDER BY id DESC LIMIT 80",
          expectedIndex: 'idx_admin_audit_target_type_id',
        },
        {
          name: 'admin:queryAdminMembers_role_status_id',
          sql: 'SELECT * FROM users WHERE role = ? AND status = ? ORDER BY id DESC LIMIT 20',
          expectedIndex: 'idx_users_role_status_id',
        },
        {
          name: 'admin:queryAdminMembers_status_id',
          sql: 'SELECT * FROM users WHERE status = ? ORDER BY id DESC LIMIT 20',
          expectedIndex: 'idx_users_status_id',
        },
      ];

      for (const tc of cases) {
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${tc.sql}`)
          .all()
          .map((r) => String((r as { detail?: string }).detail || ''))
          .join(' | ');
        expect(plan, `[${tc.name}] 应命中索引 ${tc.expectedIndex}，实际: ${plan}`).toContain(
          tc.expectedIndex
        );
        expect(plan, `[${tc.name}] 不应发生全表 SCAN，实际: ${plan}`).not.toMatch(/\bSCAN\b/);
        expect(plan, `[${tc.name}] 不应产生 TEMP B-TREE 排序，实际: ${plan}`).not.toContain('TEMP B-TREE');
        if (tc.requireCovering) {
          expect(plan, `[${tc.name}] 应命中覆盖索引 COVERING INDEX，实际: ${plan}`).toContain(
            'COVERING INDEX'
          );
        }
      }
    } finally {
      db.close();
    }
  });

  it('2. 真实商城边缘缓存键规范化：FQDN 尾点/端口/协议归一化、多空白搜索折叠、详情大小写 Slug 与前导零 ID 合并及小写 w/ 弱 ETag 304', async () => {
    const { store } = installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const [group] = await ctx.db
        .insert(categoryGroups)
        .values({ slug: 'ai-tools', name: 'AI 工具', sortOrder: 1, isActive: 1 })
        .returning();
      const [cat] = await ctx.db
        .insert(categories)
        .values({
          ownerAgentId: 0,
          groupId: group.id,
          slug: 'llm-plus',
          name: '大模型订阅',
          sortOrder: 1,
          isActive: 1,
        })
        .returning();
      const [prod] = await ctx.db
        .insert(products)
        .values({
          ownerAgentId: 0,
          categoryId: cat.id,
          slug: 'chatgpt-plus-monthly',
          title: 'ChatGPT Plus 月卡',
          basePrice: 149,
          costPrice: 100,
          stockMode: 'cards',
          isFeatured: 1,
          isActive: 1,
        })
        .returning();
      await ctx.db.insert(productCards).values({
        ownerAgentId: 0,
        productId: prod.id,
        specId: 'default',
        cardContent: 'gpt-secret-card-001',
        status: 'available',
      });

      // 2.1 FQDN 尾点、大小写 Host、显式 :443 端口与 category=FEATURED 必须命中同一缓存槽位
      const r1 = await ctx.request('https://shop.example.com/api/storefront/products', {
        headers: { Host: 'shop.example.com' },
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('X-Edge-Cache')).toBe('MISS');

      const r2 = await ctx.request(
        'http://SHOP.EXAMPLE.COM.:443/api/storefront/products?category=%20FEATURED%20&utm_medium=cpc',
        { headers: { Host: 'SHOP.EXAMPLE.COM.:443' } }
      );
      expect(r2.status).toBe(200);
      expect(r2.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(store.size).toBe(1);

      // 2.2 搜索词内部连续多空白折叠：?q=ChatGPT+++Plus 与 ?q=chatgpt%20plus 均能搜到商品且共享同一缓存键
      const q1 = await ctx.jsonRequest<{ items: Array<{ slug: string }> }>(
        'https://shop.example.com/api/storefront/products?q=ChatGPT+++Plus',
        { headers: { Host: 'shop.example.com' } }
      );
      expect(q1.status).toBe(200);
      expect(q1.headers.get('X-Edge-Cache')).toBe('MISS');
      expect(q1.data.items.map((i) => i.slug)).toEqual(['chatgpt-plus-monthly']);

      const q2 = await ctx.request('https://shop.example.com/api/storefront/products?q=chatgpt%20plus', {
        headers: { Host: 'shop.example.com' },
      });
      expect(q2.status).toBe(200);
      expect(q2.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(store.size).toBe(2);

      // 2.3 商品详情大小写混合 Slug 共享同一缓存键；前导零数字 ID 与标准数字 ID 共享同一缓存键
      const dSlug1 = await ctx.request(
        'https://shop.example.com/api/storefront/products/ChatGPT-Plus-Monthly',
        { headers: { Host: 'shop.example.com' } }
      );
      expect(dSlug1.status).toBe(200);
      expect(dSlug1.headers.get('X-Edge-Cache')).toBe('MISS');
      const detailEtag = dSlug1.headers.get('ETag') ?? '';
      expect(detailEtag).toMatch(/^W\/"/);

      const dSlug2 = await ctx.request(
        'https://shop.example.com/api/storefront/products/chatgpt-plus-monthly',
        { headers: { Host: 'shop.example.com' } }
      );
      expect(dSlug2.status).toBe(200);
      expect(dSlug2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 小写 w/"..." 弱 ETag 列表协商返回 304 且剔除 Content-Length
      const lowerWeakEtag = detailEtag.replace(/^W\//, 'w/');
      const d304 = await ctx.request(
        'https://shop.example.com/api/storefront/products/chatgpt-plus-monthly',
        {
          headers: {
            Host: 'shop.example.com',
            'If-None-Match': `w/"stale-tag", ${lowerWeakEtag}`,
          },
        }
      );
      expect(d304.status).toBe(304);
      expect(d304.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(d304.headers.has('Content-Length')).toBe(false);
      expect(await d304.text()).toBe('');

      const paddedId = `00${prod.id}`;
      const dId1 = await ctx.request(`https://shop.example.com/api/storefront/products/${paddedId}`, {
        headers: { Host: 'shop.example.com' },
      });
      const dId2 = await ctx.request(`https://shop.example.com/api/storefront/products/${prod.id}`, {
        headers: { Host: 'shop.example.com' },
      });
      expect(dId1.headers.get('X-Edge-Cache')).toBe('MISS');
      expect(dId2.headers.get('X-Edge-Cache')).toBe('HIT');
    } finally {
      ctx.close();
    }
  });

  it('3. 防惊群精准失效：待支付查单 POST 零全局缓存击穿、真实成交即时失效，且租户路由不读取/不解密 SaaS Token', async () => {
    installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });
    const ctx = createTestApp();
    try {
      await ctx.db.insert(siteSettings).values([
        { key: 'cf_saas_zone_id', value: 'zone-secret-should-not-load' },
        { key: 'cf_saas_api_token', value: 'enc:v1:broken-cipher-should-not-decrypt' },
        { key: 'saas_cname_target', value: 'cname.accthub.test' },
        { key: 'neutral_base_domain', value: 'stores.accthub.test' },
      ]);
      const routingCfg = await loadTenantBootstrapSettingsRepo(ctx.env, ctx.db, 'main.accthub.test');
      expect(routingCfg.saasCfg).toEqual({
        cnameTarget: 'cname.accthub.test',
        neutralBaseDomain: 'stores.accthub.test',
      });
      expect('apiToken' in routingCfg.saasCfg).toBe(false);
      expect('zoneId' in routingCfg.saasCfg).toBe(false);

      // 写入测试商品与一笔待支付的异步支付单
      const [group] = await ctx.db
        .insert(categoryGroups)
        .values({ slug: 'cloud', name: '云服务', sortOrder: 1, isActive: 1 })
        .returning();
      const [cat] = await ctx.db
        .insert(categories)
        .values({ ownerAgentId: 0, groupId: group.id, slug: 'vps', name: 'VPS', sortOrder: 1, isActive: 1 })
        .returning();
      const [vpsProd] = await ctx.db
        .insert(products)
        .values({
          ownerAgentId: 0,
          categoryId: cat.id,
          slug: 'tokyo-vps',
          title: '东京轻量节点',
          basePrice: 39,
          costPrice: 20,
          stockMode: 'manual',
          manualStock: 20,
          isFeatured: 1,
          isActive: 1,
        })
        .returning();
      await ctx.db
        .insert(paymentPlugins)
        .values({
          id: 'epay',
          name: '易支付',
          description: '在线支付',
          enabled: 1,
          configJson: JSON.stringify({}),
        })
        .onConflictDoNothing();

      const regRes = await ctx.jsonRequest<{ token: string }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          email: 'buyer-wave34@example.test',
          password: 'BuyerWave34Password!',
          display_name: 'Wave34 Buyer',
        }),
      });
      expect(regRes.status).toBe(200);
      const buyerAuth = { Authorization: `Bearer ${regRes.data.token}` };

      // 真实会员下单创建待支付订单与收银台凭据
      const orderRes = await ctx.jsonRequest<{
        payment_intent: { intent_no: string; view_token: string };
      }>('/api/orders', {
        method: 'POST',
        headers: buyerAuth,
        body: JSON.stringify({
          product_id: vpsProd.id,
          quantity: 1,
          contact_email: 'buyer-wave34@example.test',
          payment_method: 'epay',
        }),
      });
      expect([200, 201]).toContain(orderRes.status);
      const intentNo = orderRes.data.payment_intent.intent_no;
      expect(intentNo).toMatch(/^PAY/);

      // 预热商城目录缓存
      const warm = await ctx.request('/api/storefront/products');
      expect(warm.headers.get('X-Edge-Cache')).toBe('MISS');
      const hitBefore = await ctx.request('/api/storefront/products');
      expect(hitBefore.headers.get('X-Edge-Cache')).toBe('HIT');

      // 买家点击「刷新核实」但支付仍处于 pending：返回 200，不外泄内部头，且不会击穿全站 catalog 缓存
      const pendingCheck = await ctx.jsonRequest<{ ok: boolean; status: string }>(
        `/api/payments/intents/${intentNo}/check`,
        {
          method: 'POST',
          headers: buyerAuth,
        }
      );
      expect(pendingCheck.status).toBe(200);
      expect(pendingCheck.data.status).toBe('pending');
      expect(pendingCheck.headers.has(EDGE_CACHE_SKIP_INVALIDATION_HEADER)).toBe(false);

      const hitAfterPendingCheck = await ctx.request('/api/storefront/products');
      expect(hitAfterPendingCheck.headers.get('X-Edge-Cache')).toBe('HIT');

      // 一旦沙盒模拟付款真正完成（状态推进至 paid），全局 catalog 立即精准失效回源
      const simPay = await ctx.jsonRequest('/api/payments/sandbox/simulate-pay', {
        method: 'POST',
        body: JSON.stringify({ intent_no: intentNo }),
      });
      expect(simPay.status).toBe(200);

      const missAfterPaid = await ctx.request('/api/storefront/products');
      expect(missAfterPaid.headers.get('X-Edge-Cache')).toBe('MISS');

      // 路径级精准失效映射校验：退款策略、邮件补发、上游连通性/余额探测零误杀，分站删私有卡密仅失效本租户 catalog
      expect(resolveEdgeCacheInvalidationForPath('/api/admin/refund-policy', null)).toBeNull();
      expect(
        resolveEdgeCacheInvalidationForPath('/api/admin/orders/ORD-20261213-1/resend-email', null)
      ).toBeNull();
      expect(resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/3/test', null)).toBeNull();
      expect(resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/3/balance', null)).toBeNull();
      expect(
        resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/tickets/8/retry-replacement-email', null)
      ).toBeNull();
      expect(resolveEdgeCacheInvalidationForPath('/api/agent/private-cards/55', 42)).toEqual({
        scope: 'catalog',
        tenantAgentId: 42,
      });
    } finally {
      ctx.close();
    }
  });
});
