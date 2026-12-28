import { z } from 'zod';
import { findOffer } from '../../../find';
import { api } from '../../../shop';
import { getAuthToken } from './http';
import { articles, loadDirectory, yuan } from './platform';
/**
 * 前台商城（Storefront）领域 API 客户端
 */

import type { PublicGroupBuySessionDto } from '../../shared/contracts/commerce.contract';
import type {
  StorefrontCheckoutPreviewDto,
  StorefrontCheckoutPreviewInput,
} from '../../shared/contracts/storefront.contract';
import type { Product } from '../types';
import { apiRequest } from './http';

export const storefrontApi = {
  bootstrap: async (_bypassCache = false) => (await loadDirectory()).bootstrap,
  listProducts: async ({ category, q, tag }: { category?: string; q?: string; tag?: string }) => {
    const { items } = await loadDirectory();
    return {
      items: items.filter(
        (p) =>
          (!category ||
            category === 'all' ||
            (category === 'featured' ? p.is_featured : p.category?.slug === category)) &&
          (!tag || p.tags.includes(tag)) &&
          (!q || [p.title, p.title_en, ...p.tags].join(' ').toLowerCase().includes(q.toLowerCase()))
      ),
    };
  },
  getProduct: async (
    slug: string,
    _accessCode?: string
  ): Promise<{ product: Product; access_locked?: boolean; open_group_buys?: PublicGroupBuySessionDto[] }> => {
    const product = (await loadDirectory()).items.find((p) => p.slug === slug);
    if (!product) throw new Error('NOT_FOUND');
    const token = getAuthToken();
    if (!token) return { product };
    const { items } = await api(
      z.object({
        items: z.array(
          z.object({
            sku: z.uuid(),
            id: z.uuid(),
            goal: z.number(),
            price: z.string(),
            joined: z.number(),
            deadline: z.string(),
            mine: z.boolean(),
            available: z.boolean(),
            form: z.unknown(),
          })
        ),
      }),
      token,
      '/groups'
    );
    const group = items.find((g) => g.sku === slug && g.available && !g.mine && !g.form);
    if (!group) return { product };
    const price = yuan(group.price);
    const group_buy = {
      enabled: true,
      size: group.goal,
      price,
      hours: Math.max(1, Math.ceil((Date.parse(group.deadline) - Date.now()) / 3600000)),
    };
    return {
      product: { ...product, group_buy, sale_id: group.id },
      open_group_buys: group.joined
        ? [
            {
              id: product.id,
              code: group.id,
              product_id: product.id,
              spec_id: 'default',
              leader_name: product.title,
              required_size: group.goal,
              current_size: group.joined,
              remaining_slots: group.goal - group.joined,
              group_price: price,
              status: 'open',
              expires_at: group.deadline,
              created_at: '',
            },
          ]
        : [],
    };
  },
  conciergeMatch: async (prompt: string) => {
    const { items, offers } = await loadDirectory();
    const matches = findOffer(prompt);
    return { prompt, reasoning: '', items: items.filter((_, index) => matches(offers[index])) };
  },
  getHelp: articles,

  validateCoupon: (
    code: string,
    subtotal: number,
    context?: {
      product_id?: number;
      spec_id?: string;
      quantity?: number;
      selected_card_id?: number;
      use_promo_balance?: boolean;
      group_buy_mode?: 'regular' | 'start' | 'join';
      group_buy_code?: string;
      access_code?: string;
    }
  ) =>
    apiRequest<{
      ok: boolean;
      coupon: {
        code: string;
        name: string;
        discount_type: string;
        discount_value: number;
        min_order_amount: number;
      };
      discount_amount: number;
      final_amount: number;
    }>('/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code, subtotal, ...context }),
    }),

  checkoutPreview: (payload: StorefrontCheckoutPreviewInput, signal?: AbortSignal) =>
    apiRequest<StorefrontCheckoutPreviewDto>('/api/storefront/checkout/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  subscribeRestock: (payload: { product_id: number; spec_id?: string; email: string }) =>
    apiRequest<{ ok: boolean; message: string }>('/api/storefront/restock-subscribe', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
