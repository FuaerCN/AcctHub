import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  paymentPlugins,
  productCards,
  products,
  siteSettings,
  tenantPaymentPlugins,
  users,
} from '../../../worker/db/schema/index';
import { hashPassword } from '../../../worker/infra/auth-crypto';
import type { TestAppContext } from './test-app';

export type EqpCase = [name: string, sql: string, expectedIndex: string, flags?: 'covering' | 'index_scan'];

export const WAVE42_EQP_CASES: readonly EqpCase[] = [
  [
    'commerce:selected_card_partial_json_expr',
    "SELECT payload_json FROM payment_intents WHERE biz_type = 'order' AND CAST((payload_json ->> '$.fulfillment.selectedCardId') AS INTEGER) > 0 AND CAST((payload_json ->> '$.fulfillment.selectedCardId') AS INTEGER) = ? AND status = 'pending' AND expires_at > ?",
    'idx_payment_intents_selected_card',
  ],
  [
    'orders:findIdempotentOrder_subsite',
    "SELECT * FROM orders WHERE channel = 'web' AND idempotency_key = ? AND agent_id = ? ORDER BY checkout_payload_hash DESC LIMIT 1",
    'idx_orders_web_idempotency',
  ],
  [
    'orders:upstream_spend_window_partial_covering',
    'SELECT coalesce(sum(upstream_cost_total), 0) FROM orders WHERE upstream_cost_total > 0 AND created_at >= ?',
    'idx_orders_upstream_spend_time',
    'covering',
  ],
  [
    'orders:admin_filter_status_payment_id',
    'SELECT * FROM orders WHERE status = ? AND payment_method = ? ORDER BY id DESC LIMIT 20',
    'idx_orders_status_pay_id',
  ],
  [
    'orders:agent_filter_status_id',
    'SELECT * FROM orders WHERE agent_id = ? AND status = ? ORDER BY id DESC LIMIT 100',
    'idx_orders_agent_status_id',
  ],
  [
    'orders:private_owner_orders_id_desc',
    'SELECT * FROM orders WHERE product_owner_agent_id = ? ORDER BY id DESC LIMIT 80',
    'idx_orders_owner_id',
  ],
  [
    'orders:upstream_delivered_profit_agg_covering',
    "SELECT count(*), sum(total_amount), sum(commission_amount), sum(upstream_cost_total) FROM orders WHERE fulfillment_source = 'upstream' AND status = 'delivered'",
    'idx_orders_fulfill_status_agg',
    'covering',
  ],
  [
    'orders:recoverImmediateOrderAborts_rewritten',
    "SELECT order_no FROM orders WHERE status = 'processing' AND EXISTS (SELECT 1 FROM wallet_events WHERE event_key = json_array('order-abort-request', orders.order_no)) ORDER BY id ASC LIMIT 30",
    'idx_orders_status',
  ],
  [
    'coupons:owner_code_upper_expr',
    'SELECT * FROM coupons WHERE owner_agent_id = ? AND upper(code) = ? LIMIT 1',
    'idx_coupons_owner_code_upper',
  ],
  [
    'cdks:code_upper_expr',
    'SELECT * FROM recharge_cdks WHERE upper(code) = ? LIMIT 1',
    'idx_cdks_code_upper',
  ],
  [
    'wallet:transactions_user_type_id_desc',
    "SELECT * FROM wallet_transactions WHERE user_id = ? AND type = 'cdk_redeem' ORDER BY id DESC LIMIT 20",
    'idx_wallet_tx_user_type_id',
  ],
  [
    'cards:private_owner_list_id_desc',
    'SELECT * FROM product_cards WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 200',
    'idx_cards_owner_id',
  ],
  [
    'cards:admin_export_product_status_id_asc',
    'SELECT * FROM product_cards WHERE product_id = ? AND status = ? ORDER BY id ASC LIMIT 5000',
    'idx_cards_prod_status_id',
  ],
  [
    'cards:private_owner_product_id_desc',
    'SELECT * FROM product_cards WHERE owner_agent_id = ? AND product_id = ? ORDER BY id DESC LIMIT 200',
    'idx_cards_owner_prod_id',
  ],
  [
    'cards:private_owner_product_status_id_desc',
    'SELECT * FROM product_cards WHERE owner_agent_id = ? AND product_id = ? AND status = ? ORDER BY id DESC LIMIT 200',
    'idx_cards_owner_prod_status_id',
  ],
  [
    'cards:available_counts_by_spec_covering',
    "SELECT product_id, spec_id, count(*) FROM product_cards WHERE owner_agent_id = 0 AND status = 'available' AND is_loop = 0 GROUP BY product_id, spec_id",
    'idx_cards_owner_status_prod_spec_loop',
    'covering',
  ],
  [
    'products:by_upstream_source',
    'SELECT id FROM products WHERE upstream_source_id = ?',
    'idx_products_upstream_source',
    'covering',
  ],
  [
    'products:private_owner_source_id_desc',
    "SELECT * FROM products WHERE owner_agent_id = ? AND product_source = 'agent_private' ORDER BY id DESC",
    'idx_products_owner_source_id',
  ],
  [
    'products:admin_owner_sort_id',
    'SELECT * FROM products WHERE owner_agent_id = 0 ORDER BY sort_order ASC, id ASC',
    'idx_products_owner_sort_id',
  ],
  [
    'categories:owner_group_sort',
    'SELECT max(sort_order) FROM categories WHERE owner_agent_id = 0 AND group_id = ?',
    'idx_categories_owner_group_sort',
    'covering',
  ],
  [
    'categories:active_owner_sort',
    'SELECT * FROM categories WHERE is_active = 1 AND owner_agent_id = 0 ORDER BY sort_order ASC, id ASC',
    'idx_categories_active_owner_sort',
  ],
  [
    'users:referral_code_upper_expr',
    'SELECT id FROM users WHERE upper(referral_code) = ? LIMIT 1',
    'idx_users_referral_code_upper',
    'covering',
  ],
  [
    'users:count_referred_by_covering',
    'SELECT count(*) FROM users WHERE referred_by_user_id = ?',
    'idx_users_referred_by',
    'covering',
  ],
  [
    'auth:known_login_ip_covering',
    'SELECT id FROM user_login_logs WHERE user_id = ? AND ip = ? AND created_at >= ? LIMIT 1',
    'idx_login_logs_user_ip_time',
    'covering',
  ],
  [
    'announcements:owner_pinned_desc_id_desc',
    'SELECT * FROM announcements WHERE owner_agent_id = ? ORDER BY is_pinned DESC, id DESC',
    'idx_announcements_owner_pinned_id',
  ],
  [
    'help:owner_sort_id',
    'SELECT * FROM help_articles WHERE owner_agent_id = ? ORDER BY sort_order ASC, id ASC',
    'idx_help_articles_owner_sort',
  ],
  [
    'support:active_after_sale_guard_covering',
    "SELECT id FROM support_tickets WHERE order_no = ? AND category = 'after_sale' AND status = 'open' LIMIT 1",
    'idx_tickets_order_cat_status',
    'covering',
  ],
  [
    'support:ticket_messages_latest_role_covering',
    'SELECT id, sender_role FROM ticket_messages WHERE ticket_id = ? ORDER BY id DESC LIMIT 1',
    'idx_ticket_msgs_ticket_id_role',
    'covering',
  ],
  [
    'refund:agent_open_recoveries_partial',
    'SELECT * FROM refund_commission_recoveries WHERE beneficiary_agent_id = ? AND receivable_amount >= 0.01 ORDER BY order_no ASC',
    'idx_refund_recoveries_agent_open',
  ],
  [
    'commerce:open_group_buys_sorted',
    "SELECT * FROM group_buy_sessions WHERE site_agent_id = ? AND product_id = ? AND status = 'open' AND current_size < required_size AND datetime(expires_at) > datetime(?) ORDER BY expires_at ASC, current_size DESC LIMIT 20",
    'idx_group_buy_sessions_open_sort',
  ],
  [
    'upstream:active_autosync_sources',
    "SELECT * FROM upstream_sources WHERE status = 'active' AND auto_sync_enabled = 1",
    'idx_upstream_sources_status_autosync',
  ],
  [
    'upstream:bindings_product_spec_priority_id',
    'SELECT * FROM product_upstream_bindings WHERE product_id = ? AND spec_id = ? ORDER BY priority ASC, id ASC',
    'idx_bindings_prod_spec_prio_id',
  ],
  [
    'upstream:latest_succeeded_replacement',
    "SELECT * FROM upstream_orders WHERE local_order_no = ? AND purpose = 'after_sale_replace' AND status = 'succeeded' ORDER BY id DESC LIMIT 1",
    'idx_up_orders_local_purpose_status_id',
  ],
  [
    'upstream:poll_unsynced_settled_rewritten',
    "SELECT id, updated_at FROM upstream_orders WHERE local_order_no IN (SELECT order_no FROM orders WHERE status = 'upstream_pending') AND purpose IN ('order_fulfill', 'manual_retry') AND status = 'succeeded' LIMIT 25",
    'idx_up_orders_local_purpose_status_id',
  ],
  [
    'agents:admin_overview_depth_asc_id_desc',
    'SELECT * FROM agents ORDER BY depth ASC, id DESC LIMIT 500',
    'idx_agents_depth_id',
    'index_scan',
  ],
];

export async function seedWave42MultiTenantStorefront(ctx: TestAppContext) {
  await ctx.db.insert(siteSettings).values([
    { key: 'brand_name', value: 'AcctHub Main' },
    { key: 'neutral_base_domain', value: 'shop.example.com' },
    { key: 'saas_allow_private_products_global', value: '1' },
    { key: 'saas_allow_own_payment_global', value: '1' },
  ]);
  await ctx.db.insert(paymentPlugins).values([
    {
      id: 'epay',
      name: '易支付',
      description: '易支付通道',
      enabled: 1,
      configJson: JSON.stringify({ api_url: '', pid: '1001', key: 'epay-main-key' }),
    },
    {
      id: 'stripe',
      name: 'Stripe',
      description: 'Stripe 国际卡',
      enabled: 1,
      configJson: JSON.stringify({ secret_key: 'sk_test_w42', webhook_secret: 'whsec_w42_secret' }),
    },
  ]);

  const [tier] = await ctx.db
    .insert(agentTiers)
    .values({
      ownerAgentId: 0,
      code: 'partner-pro',
      name: '高级合伙人',
      levelRank: 3,
      minRecharge: 0,
      discountRate: 0.8,
      commissionRate: 0.2,
      allowCustomDomain: 1,
      maxCustomDomains: 3,
      allowPrivateProducts: 1,
      allowOwnPayment: 1,
    })
    .returning();

  const pwdHash = await hashPassword('Wave42Pass!123');
  const [userA, userB, buyer] = await ctx.db
    .insert(users)
    .values([
      { email: 'agent-a@example.test', displayName: 'Agent A', passwordHash: pwdHash, role: 'agent' },
      { email: 'agent-b@example.test', displayName: 'Agent B', passwordHash: pwdHash, role: 'agent' },
      { email: 'buyer-w42@example.test', displayName: 'Buyer', passwordHash: pwdHash, balance: 500 },
    ])
    .returning();

  const [agentA] = await ctx.db
    .insert(agents)
    .values([
      {
        userId: userA.id,
        slug: 'alpha',
        brandName: 'Alpha Store',
        apiKey: 'ak_alpha_wave42',
        tierId: tier.id,
        status: 'active',
        allowPrivateProductsOverride: 1,
        allowOwnPaymentOverride: 1,
      },
      {
        userId: userB.id,
        slug: 'bravo',
        brandName: 'Bravo Store',
        apiKey: 'ak_bravo_wave42',
        tierId: tier.id,
        status: 'active',
        allowPrivateProductsOverride: 1,
      },
    ])
    .returning();

  await ctx.db.insert(tenantPaymentPlugins).values({
    ownerAgentId: agentA.id,
    pluginId: 'epay',
    enabled: 1,
    configJson: JSON.stringify({ api_url: '', pid: '2002', key: 'alpha-epay-key' }),
  });
  await ctx.db.insert(users).values({
    email: 'alpha-buyer@example.test',
    displayName: 'Alpha Buyer',
    passwordHash: pwdHash,
    siteAgentId: agentA.id,
    balance: 200,
  });

  const [grp] = await ctx.db
    .insert(categoryGroups)
    .values({ slug: 'cloud-w42', name: '云服务', sortOrder: 1, isActive: 1 })
    .returning();
  const [mainCat, privCatA] = await ctx.db
    .insert(categories)
    .values([
      { ownerAgentId: 0, groupId: grp.id, slug: 'main-cat', name: '主站分类', isActive: 1 },
      { ownerAgentId: agentA.id, groupId: grp.id, slug: 'alpha-cat', name: 'Alpha 私有', isActive: 1 },
    ])
    .returning();

  const [mainProd, selectProd, privProdA] = await ctx.db
    .insert(products)
    .values([
      {
        ownerAgentId: 0,
        categoryId: mainCat.id,
        slug: 'main-standard',
        title: '主站标准卡',
        basePrice: 20,
        isFeatured: 1,
        isActive: 1,
        specsJson: JSON.stringify([{ id: 'default', name: '月卡', price: 20 }]),
      },
      {
        ownerAgentId: 0,
        categoryId: mainCat.id,
        slug: 'main-selectable',
        title: '主站靓号选号卡',
        basePrice: 30,
        isFeatured: 1,
        isActive: 1,
        allowCardSelection: 1,
        cardSelectFee: 2,
        specsJson: JSON.stringify([{ id: 'default', name: '靓号', price: 30 }]),
      },
      {
        ownerAgentId: agentA.id,
        productSource: 'agent_private',
        categoryId: privCatA.id,
        slug: 'alpha-private-vip',
        title: 'Alpha 独享私有卡',
        basePrice: 15,
        isFeatured: 1,
        isActive: 1,
        specsJson: JSON.stringify([{ id: 'default', name: '独享', price: 15 }]),
      },
    ])
    .returning();

  const [, selectableCard] = await ctx.db
    .insert(productCards)
    .values([
      { ownerAgentId: 0, productId: mainProd.id, specId: 'default', cardContent: 'MAIN-CARD-1' },
      {
        ownerAgentId: 0,
        productId: selectProd.id,
        specId: 'default',
        cardContent: 'VIP-8888-CARD',
        publicLabel: '靓号 8888',
      },
      { ownerAgentId: agentA.id, productId: privProdA.id, specId: 'default', cardContent: 'ALPHA-PRIV-1' },
      { ownerAgentId: agentA.id, productId: privProdA.id, specId: 'default', cardContent: 'ALPHA-PRIV-2' },
    ])
    .returning();

  const loginMain = await ctx.jsonRequest<{ token: string }>('https://shop.example.com/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: buyer.email, password: 'Wave42Pass!123' }),
  });
  const loginAlpha = await ctx.jsonRequest<{ token: string }>(
    'https://alpha.shop.example.com/api/auth/login',
    {
      method: 'POST',
      body: JSON.stringify({ email: 'alpha-buyer@example.test', password: 'Wave42Pass!123' }),
    }
  );

  return {
    agentA,
    buyer,
    mainProd,
    selectProd,
    privProdA,
    selectableCard,
    mainBuyerAuth: { Authorization: `Bearer ${loginMain.data.token}` },
    alphaBuyerAuth: { Authorization: `Bearer ${loginAlpha.data.token}` },
  };
}
