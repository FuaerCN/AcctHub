import { z } from 'zod';
import { BUSINESS_LIMITS } from '../constants/limits';
import type { ProductSpecDto } from './catalog.contract';

/** 前台商品列表查询参数 */
export const storefrontProductsQuerySchema = z.object({
  category: z.string().trim().max(80).default('featured'),
  q: z.string().trim().max(120).optional().default(''),
  tag: z.string().trim().max(60).optional().default(''),
});

/** 前台商品详情路径参数 */
export const storefrontProductParamSchema = z.object({
  idOrSlug: z.string().trim().min(1, '商品标识不能为空').max(120),
});

/** 智能导购意图匹配入参 */
export const conciergeMatchInputSchema = z.object({
  prompt: z.string().trim().max(500).optional().default(''),
});

/** 结账页优惠券预检入参（支持可选商品/规格/数量/拼团上下文进行分站拿货底价与毛利上限校验） */
export const validateCouponInputSchema = z.object({
  code: z.string().trim().min(1, '请输入优惠券码').max(64),
  subtotal: z.coerce.number().nonnegative().optional().default(0),
  product_id: z.coerce.number().int().positive().optional(),
  spec_id: z.string().trim().max(80).optional(),
  quantity: z.coerce.number().int().min(1).max(BUSINESS_LIMITS.MAX_ORDER_QUANTITY).optional(),
  selected_card_id: z.coerce.number().int().positive().optional(),
  use_promo_balance: z.boolean().optional(),
  group_buy_mode: z.enum(['regular', 'start', 'join']).optional(),
  group_buy_code: z.string().trim().max(32).optional(),
  access_code: z.string().trim().max(64).optional(),
});

export const validateCouponSchema = validateCouponInputSchema;

/** 结账页只读试算入参（复用服务端同源计价与毛利底价防击穿校验） */
export const storefrontCheckoutPreviewSchema = z.object({
  product_id: z.coerce.number().int().positive('无效的商品 ID'),
  spec_id: z.string().trim().max(80).optional(),
  quantity: z.coerce.number().int().min(1).max(BUSINESS_LIMITS.MAX_ORDER_QUANTITY).optional().default(1),
  coupon_code: z.string().trim().max(64).optional(),
  use_promo_balance: z.boolean().optional().default(false),
  selected_card_id: z.coerce.number().int().positive().optional(),
  group_buy_mode: z.enum(['regular', 'start', 'join']).optional(),
  group_buy_code: z.string().trim().max(32).optional(),
  access_code: z.string().trim().max(64).optional(),
});

/** 结账页只读试算响应 DTO（严禁下发分站拿货折扣或成本底价） */
export interface StorefrontCheckoutPreviewDto {
  unit_price: number;
  subtotal: number;
  coupon_discount: number;
  coupon_valid: boolean;
  coupon_error?: string;
  promo_used_amount: number;
  total_amount: number;
}

/** 前台展示规格扩展价格字段（秒杀前零售价、受拿货底价保护的规格会员价） */
export interface StorefrontProductSpecDto extends ProductSpecDto {
  pre_flash_price?: number;
  member_price?: number | null;
  bulk_tier_unit_prices?: Record<number, number>;
}

/** 前台商品响应价格扩展字段 */
export interface StorefrontProductPricingDto {
  pre_flash_price?: number;
  member_price?: number | null;
}

export type StorefrontProductsQuery = z.infer<typeof storefrontProductsQuerySchema>;
export type ConciergeMatchInput = z.infer<typeof conciergeMatchInputSchema>;
export type ValidateCouponInput = z.infer<typeof validateCouponInputSchema>;
export type StorefrontCheckoutPreviewInput = z.infer<typeof storefrontCheckoutPreviewSchema>;
