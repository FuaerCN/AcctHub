import {
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_LEVELS,
  TENANT_DOMAIN_STATUSES,
  upsertProductInputSchema,
} from '@shared/index';
import { z } from 'zod';

const bitOrBoolSchema = z.union([
  z.boolean(),
  z.coerce
    .number()
    .int()
    .min(0)
    .max(1)
    .transform((v) => v === 1),
]);

const bitNumberSchema = z.union([
  z.boolean().transform((v) => (v ? 1 : 0)),
  z.coerce.number().int().min(0).max(1),
]);

const nullableNonNegNumberSchema = z.preprocess(
  (v) => (v === '' ? null : v),
  z.coerce.number().finite().nonnegative().nullable().optional()
);

/** 全局运营设置批量更新校验 */
export const adminSettingsUpdateSchema = z.record(
  z.string().trim().min(1, '配置键名不能为空').max(80),
  z.union([z.string().max(100_000), z.number(), z.boolean()]).transform(String)
);

/** 直属下级弹窗推送历史 ID 路径参数 */
export const downlinePopupHistoryParamSchema = z.object({
  historyId: z.string().trim().min(1, '历史记录 ID 不能为空').max(80),
});

/** Cloudflare for SaaS 与平台分润抽成配置 */
export const adminSaasConfigSchema = z.object({
  neutral_base_domain: z.string().trim().max(253).optional(),
  saas_cname_target: z.string().trim().max(253).optional(),
  cf_saas_zone_id: z.string().trim().max(120).optional(),
  cf_saas_api_token: z.string().trim().max(300).optional(),
  clear_cf_token: z.boolean().optional(),
  agent_signup_platform_fee_pct: z.coerce.number().finite().min(0).max(80).optional(),
  agent_withdrawal_fee_pct: z.coerce.number().finite().min(0).max(30).optional(),
});

/** 创建一级大类 */
export const adminCreateGroupSchema = z.object({
  slug: z.string().trim().max(80).optional().default(''),
  name: z.string().trim().min(1, '大类名称不能为空').max(80),
  name_en: z.string().trim().max(120).optional(),
  sort_order: z.coerce.number().int().min(-1000).max(10000).optional(),
});

/** 更新一级大类 */
export const adminUpdateGroupSchema = adminCreateGroupSchema.partial().extend({
  is_active: bitNumberSchema.optional(),
});

/** 创建二级分类 */
export const adminCreateCategorySchema = z.object({
  group_id: z.coerce.number().int().positive('请选择有效的一级大类'),
  slug: z.string().trim().max(80).optional(),
  name: z.string().trim().min(1, '分类名称不能为空').max(80),
  name_en: z.string().trim().max(120).optional(),
  icon: z.string().trim().max(48).optional(),
  badge_text: z.string().trim().max(32).optional(),
  schema_type: z.string().trim().max(48).optional(),
  sort_order: z.coerce.number().int().min(-1000).max(10000).optional(),
});

/** 更新二级分类 */
export const adminUpdateCategorySchema = adminCreateCategorySchema.partial().extend({
  is_active: bitNumberSchema.optional(),
});

const adminProductSpecSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(120),
    name_en: z.string().trim().max(120).optional(),
    price: z.coerce.number().finite().nonnegative(),
    base_price: z.coerce.number().finite().nonnegative().optional(),
    cost_price: nullableNonNegNumberSchema,
    original_price: nullableNonNegNumberSchema,
    badge: z.string().trim().max(32).optional(),
    description: z.string().trim().max(240).optional(),
    seat_slots: z.coerce.number().int().positive().optional(),
    api_credit_usd: z.coerce.number().finite().nonnegative().optional(),
  })
  .passthrough();

/** 创建主站商品（完全兼容前端 EditableProduct 草稿对象与精简测试载荷） */
export const adminCreateProductSchema = upsertProductInputSchema
  .extend({
    id: z.unknown().optional(),
    category_id: z.coerce.number().int().positive('请选择有效的商品分类'),
    slug: z.string().trim().max(120).optional(),
    base_price: z.coerce.number().finite().nonnegative().max(1_000_000),
    original_price: nullableNonNegNumberSchema,
    cost_price: nullableNonNegNumberSchema,
    wholesale_discount: z.coerce.number().finite().min(0.1).max(1).optional(),
    manual_stock: z.coerce.number().int().nonnegative().optional(),
    seat_total: z.coerce.number().int().nonnegative().max(20).optional(),
    seat_used: z.coerce.number().int().nonnegative().max(20).optional(),
    sort_order: z.coerce.number().int().optional(),
    warranty_days: z.coerce.number().int().nonnegative().max(3650).optional(),
    flash_sale_price: nullableNonNegNumberSchema,
    group_buy_price: nullableNonNegNumberSchema,
    member_price: nullableNonNegNumberSchema,
    specs: z.array(adminProductSpecSchema).max(30).optional(),
    faq: z
      .array(
        z.object({
          q: z.string().trim().max(240),
          a: z.string().trim().max(2000),
        })
      )
      .max(20)
      .optional(),
  })
  .passthrough();

/** 更新主站商品（支持局部开关/文案回写及全量编辑） */
export const adminUpdateProductSchema = adminCreateProductSchema.partial().passthrough();

/** 卡密 ID 路径参数 */
export const adminCardIdParamSchema = z.object({
  cardId: z.coerce.number().int().positive('无效的卡密 ID'),
});

/** 批量导入商品卡密请求体 */
export const adminImportProductCardsSchema = z.object({
  spec_id: z.string().trim().min(1).max(64).optional().default('default'),
  lines: z.string().max(1_000_000).optional().default(''),
  is_loop: z.boolean().optional(),
  dedupe: z.boolean().optional(),
  default_select_fee: z.coerce.number().finite().min(0).max(9999).optional(),
});

/** 创建公告 */
export const adminCreateAnnouncementSchema = z.object({
  title: z.string().trim().min(1, '公告标题不能为空').max(160),
  content: z.string().trim().min(1, '公告内容不能为空').max(20000),
  level: z.enum(ANNOUNCEMENT_LEVELS).optional().default('info'),
  audience: z.enum(ANNOUNCEMENT_AUDIENCES).optional().default('storefront'),
  is_pinned: bitOrBoolSchema.optional().default(false),
});

/** 更新公告 */
export const adminUpdateAnnouncementSchema = adminCreateAnnouncementSchema.partial();

/** 创建帮助文章 */
export const adminCreateHelpSchema = z.object({
  category: z.string().trim().max(60).optional().default('入门指南'),
  title: z.string().trim().min(1, '标题不能为空').max(160),
  content: z.string().trim().min(1, '正文不能为空').max(50000),
  sort_order: z.coerce.number().int().min(-1000).max(10000).optional().default(10),
});

/** 更新帮助文章 */
export const adminUpdateHelpSchema = adminCreateHelpSchema.partial();

/** 调整代理配置与单店能力覆写 */
export const adminUpdateAgentSchema = z.object({
  status: z.enum(['active', 'suspended']).optional(),
  commission_rate: z.coerce.number().finite().min(0).max(0.8).optional(),
  markup_percent: z.coerce.number().finite().min(0).max(500).optional(),
  tier_id: z.coerce.number().int().positive().optional(),
  allow_private_products_override: z.union([z.literal(0), z.literal(1), z.null()]).optional(),
  allow_own_payment_override: z.union([z.literal(0), z.literal(1), z.null()]).optional(),
});

/** 查询 SaaS 域名列表状态筛选 */
export const adminDomainsQuerySchema = z.object({
  status: z.enum([...TENANT_DOMAIN_STATUSES, 'all', '']).optional(),
});

/** 代理等级毛利亏损预览查询参数 */
export const adminTierLossPreviewQuerySchema = z.object({
  code: z.string().trim().max(64).optional(),
  discount_rate: z.coerce.number().finite().min(0.1).max(1),
});

/** 创建主站代理等级（保留 passthrough 兼容 force_allow_loss 防亏测试契约） */
export const adminCreateAgentTierSchema = z
  .object({
    code: z.string().trim().max(64).optional(),
    name: z.string().trim().min(1, '等级名称不能为空').max(64),
    level_rank: z.coerce.number().int().min(1).max(1000).optional(),
    min_recharge: z.coerce.number().finite().min(0).max(1_000_000).optional(),
    discount_rate: z.coerce.number().finite().min(0.1).max(1).optional(),
    commission_rate: z.coerce.number().finite().min(0).max(0.8).optional(),
    sub_override_rate: z.coerce.number().finite().min(0).max(0.8).optional(),
    max_sub_agents: z.coerce.number().int().min(0).max(100_000).optional(),
    allow_custom_domain: z.boolean().optional(),
    max_custom_domains: z.coerce.number().int().min(0).max(100).optional(),
    allow_private_products: z.boolean().optional(),
    allow_own_payment: z.boolean().optional(),
    badge_color: z.string().trim().max(32).optional(),
    perks: z.array(z.string().max(200)).max(20).optional(),
    loss_confirmation: z.string().trim().max(200).optional(),
  })
  .passthrough();

/** 更新主站代理等级 */
export const adminUpdateAgentTierSchema = adminCreateAgentTierSchema.partial().passthrough();

/** 退款策略设置 */
export const adminRefundPolicySchema = z.object({
  mode: z.enum(['manual', 'automatic']),
});

/** 订单号路径参数 */
export const orderNoParamSchema = z.object({
  orderNo: z.string().trim().min(2, '订单号格式无效').max(64),
});

/** 管理员订单退款请求体（兼容仅传 { restock } / {} 与带证据的结构化退款） */
export const adminRefundOrderSchema = z.object({
  action: z.enum(['request', 'query', 'confirm']).optional(),
  route: z.enum(['original_payment', 'wallet', 'wallet_compensation']).optional(),
  restock: z.boolean().optional(),
  evidence: z
    .object({
      originalPayment: z.string().trim().min(1).max(160),
      amount: z.number().finite().positive(),
      currency: z.string().trim().min(3).max(4),
      reference: z.string().trim().min(3).max(128),
    })
    .optional(),
});

/** 提现审核请求体 */
export const adminReviewWithdrawalSchema = z.object({
  action: z.enum(['paid', 'rejected']),
  admin_note: z.string().trim().max(300).optional().default(''),
});

/** 创建优惠券请求体（允许留空 code 自动生成） */
export const adminCreateCouponSchema = z.object({
  code: z.string().trim().max(32).optional(),
  name: z.string().trim().max(80).optional(),
  discount_type: z.enum(['fixed', 'percent']).optional().default('fixed'),
  discount_value: z.coerce.number().finite().positive('优惠面额必须大于 0'),
  min_order_amount: z.coerce.number().finite().min(0).max(1_000_000).optional().default(0),
  max_uses: z.coerce.number().int().min(0).max(1_000_000).optional().default(100),
  expires_at: z.string().trim().max(40).optional(),
});

/** 启用/停用优惠券请求体 */
export const adminUpdateCouponSchema = z.object({
  is_active: bitNumberSchema,
});

/** 批量生成充值 CDK 请求体 */
export const adminGenerateCdksSchema = z.object({
  amount: z.coerce.number().finite().min(1).max(50000),
  count: z.coerce.number().int().min(1).max(50).optional().default(5),
  batch_note: z.string().trim().max(80).optional().default(''),
  prefix: z.string().trim().max(12).optional(),
});

/** 管理员回复工单请求体 */
export const adminReplyTicketSchema = z.object({
  content: z.string().trim().min(1, '回复内容不能为空').max(3000),
  status: z.enum(['admin_replied', 'resolved', 'closed']).optional(),
});

/** 管理员调整工单状态请求体 */
export const adminUpdateTicketStatusSchema = z.object({
  status: z.enum(['open', 'agent_replied', 'escalated', 'admin_replied', 'resolved', 'closed']),
});

/** 更新运维告警配置请求体 */
export const adminUpdateNotifyConfigSchema = z.object({
  tg_bot_token: z.string().trim().max(200).optional(),
  clear_tg_token: z.boolean().optional(),
  tg_chat_id: z.string().trim().max(64).optional(),
  webhook_url: z.string().trim().max(500).optional(),
  events: z
    .array(z.enum(['new_order', 'new_ticket', 'low_stock', 'withdrawal', 'restock', 'upstream_alert']))
    .max(20)
    .optional(),
  low_stock_threshold: z.coerce.number().int().min(0).max(10000).optional(),
});

/** 支付插件路径参数 */
export const adminPaymentPluginParamSchema = z.object({
  id: z.enum([
    'balance',
    'demo_instant',
    'epay',
    'stripe',
    'alipay_f2f',
    'usdt_trc20',
    'usdt_bep20',
    'usdt_erc20',
  ]),
});

/** 更新支付插件配置请求体 */
export const adminUpdatePaymentPluginSchema = z.object({
  enabled: z.boolean().optional(),
  config: z
    .record(z.string().max(64), z.union([z.string().max(4000), z.number(), z.boolean()]).transform(String))
    .optional(),
});

/** 财务对账天数查询参数 */
export const adminFinanceDaysQuerySchema = z.object({
  days: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(365).optional()),
});

/** 放行风控订单请求体 */
export const adminApproveRiskSchema = z.object({
  note: z.string().trim().max(240).optional().default(''),
});

/** 卡密明文片段反查查询参数 */
export const adminCardsLookupQuerySchema = z.object({
  q: z.string().trim().min(3, '请至少输入 3 个字符进行卡密反查').max(120),
});

/** 卡密 TXT 导出查询参数 */
export const adminCardsExportQuerySchema = z.object({
  spec_id: z.string().trim().max(64).optional(),
});
