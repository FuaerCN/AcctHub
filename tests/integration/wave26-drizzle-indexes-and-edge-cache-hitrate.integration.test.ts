import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
  withEdgeCache,
} from '../../worker/infra/security';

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

describe('Wave 26：Drizzle 14 组高频复合索引覆盖与边缘缓存命中率/路径精准失效集成验证', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    vi.unstubAllGlobals();
  });

  it('1. 新增 14 条高频 Cron/Webhook/财务哨兵/商城与后台分页查询全部命中复合索引，零 SCAN 且零 TEMP B-TREE', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }

      const cases: Array<{ name: string; sql: string; expectedIndex: string }> = [
        {
          name: 'order_refunds:automatic_stripe_poll_cron',
          sql: "SELECT * FROM order_refunds WHERE mode = 'automatic' AND route = 'original_payment' AND provider = 'stripe' AND status = 'pending' AND updated_at <= ? ORDER BY updated_at ASC, order_no ASC LIMIT 20",
          expectedIndex: 'idx_order_refunds_poll',
        },
        {
          name: 'upstream_orders:webhook_by_source_up_order_no',
          sql: 'SELECT * FROM upstream_orders WHERE source_id = ? AND upstream_order_no = ? LIMIT 1',
          expectedIndex: 'idx_up_orders_source_up_no',
        },
        {
          name: 'upstream_orders:admin_list_by_source',
          sql: 'SELECT * FROM upstream_orders WHERE source_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_up_orders_source_id',
        },
        {
          name: 'upstream_orders:active_replacement_by_order',
          sql: "SELECT * FROM upstream_orders WHERE replacement_order_no = ? AND purpose = 'after_sale_replace' AND status IN ('pending', 'timeout_unknown', 'succeeded')",
          expectedIndex: 'idx_up_orders_replace_order',
        },
        {
          name: 'upstream_items:admin_list_by_source',
          sql: 'SELECT * FROM upstream_items WHERE source_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_upstream_items_source_id',
        },
        {
          name: 'affiliate_ledgers:pending_recovery_cron',
          sql: "SELECT * FROM affiliate_ledgers WHERE status = 'pending' ORDER BY id ASC LIMIT 30",
          expectedIndex: 'idx_affiliate_status_id',
        },
        {
          name: 'wallet_transactions:finance_sentinel_order_pay',
          sql: "SELECT * FROM wallet_transactions WHERE type = 'order_pay' AND ref_no <> ''",
          expectedIndex: 'idx_wallet_tx_type_ref',
        },
        {
          name: 'wallet_transactions:by_ref_no',
          sql: 'SELECT * FROM wallet_transactions WHERE ref_no = ?',
          expectedIndex: 'idx_wallet_tx_ref',
        },
        {
          name: 'categories:storefront_owner_sort',
          sql: 'SELECT * FROM categories WHERE owner_agent_id = ? ORDER BY sort_order ASC, id ASC',
          expectedIndex: 'idx_categories_owner_sort',
        },
        {
          name: 'agent_tiers:storefront_owner_rank',
          sql: 'SELECT * FROM agent_tiers WHERE owner_agent_id = ? ORDER BY level_rank ASC LIMIT 1',
          expectedIndex: 'idx_agent_tiers_owner_rank',
        },
        {
          name: 'product_cards:admin_inventory_by_product',
          sql: 'SELECT * FROM product_cards WHERE product_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_cards_prod_id',
        },
        {
          name: 'users:admin_agent_members_by_site',
          sql: 'SELECT * FROM users WHERE site_agent_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_users_site_id',
        },
        {
          name: 'coupons:admin_agent_list_by_owner',
          sql: 'SELECT * FROM coupons WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_coupons_owner_id',
        },
        {
          name: 'group_buy_members:member_history_by_user',
          sql: 'SELECT * FROM group_buy_members WHERE user_id = ? ORDER BY id DESC LIMIT 20',
          expectedIndex: 'idx_group_buy_members_user_id',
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
      }
    } finally {
      db.close();
    }
  });

  it('2. 边缘缓存键规范化：尾斜杠、默认 category=featured 与大小写搜索词共享同一缓存键与 Singleflight 计算', async () => {
    const { store } = installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });

    let computeCalls = 0;
    const app = new Hono();
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(
        c,
        10,
        async () => {
          computeCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, seq: computeCalls };
        },
        {
          namespace: 'catalog',
          allowedQueryParams: ['category', 'q', 'tag'],
          tenantScope: 't_0',
          normalizeQueryParam: (key, value) => {
            if (key === 'category' && value === 'featured') return '';
            if (key === 'q') return value.toLowerCase();
            return value;
          },
        }
      )
    );
    app.get('/api/storefront/products/', (c) =>
      withEdgeCache(
        c,
        10,
        async () => {
          computeCalls += 1;
          return { ok: true, seq: computeCalls };
        },
        {
          namespace: 'catalog',
          allowedQueryParams: ['category', 'q', 'tag'],
          tenantScope: 't_0',
          normalizeQueryParam: (key, value) => {
            if (key === 'category' && value === 'featured') return '';
            if (key === 'q') return value.toLowerCase();
            return value;
          },
        }
      )
    );

    // 并发请求：无参 + category=featured + 尾斜杠 + UTM 噪声 -> 仅触发 1 次 compute
    const [r1, r2, r3] = await Promise.all([
      app.request('https://shop.example.com/api/storefront/products'),
      app.request('https://shop.example.com/api/storefront/products?category=featured&utm_source=x'),
      app.request('https://shop.example.com/api/storefront/products/?category=featured'),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(computeCalls).toBe(1);
    expect(store.size).toBe(1);

    // 后续命中边缘缓存
    const hit = await app.request('https://shop.example.com/api/storefront/products?category=featured');
    expect(hit.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(computeCalls).toBe(1);

    // 搜索词大小写与首尾空白归一化：?q=ChatGPT 与 ?q=%20chatgpt%20 共享同一缓存键
    const q1 = await app.request('https://shop.example.com/api/storefront/products?q=ChatGPT');
    const q2 = await app.request('https://shop.example.com/api/storefront/products?q=%20chatgpt%20');
    expect(q1.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(q2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(computeCalls).toBe(2);
    expect(store.size).toBe(2);
  });

  it('3. 路径级边缘缓存失效精细化：分站密钥轮换/弹窗历史/下级管理零误杀，商品覆写与通知设置精准分域失效', () => {
    // 零误杀：不影响公开商城缓存的分站管理写操作
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/rotate-key', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/api-whitelist', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/notices/popup-history/h1', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/my-tiers/3', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/downlines/7', 42)).toBeNull();

    // 精准分域：分站商品覆写仅失效本租户 catalog；通知/站点/推广配置仅失效本租户 bootstrap
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/products/12/override', 42)).toEqual({
      scope: 'catalog',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/notices/settings', 42)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/site-settings', 42)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/affiliate-config', 42)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 42,
    });

    // 总控精准分域：商贸巡检仅失效 catalog，域名授权仅失效 bootstrap
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/commerce/run-maintenance', null)).toEqual({
      scope: 'catalog',
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/domains/9/authorize', null)).toEqual({
      scope: 'bootstrap',
    });
  });
});
