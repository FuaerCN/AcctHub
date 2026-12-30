import { z } from 'zod';
import { findOffer } from '../../../find';
import { api } from '../../../shop';
import type { HelpArticle } from '../types/storefront';
import { content } from './articles';
import { getAuthToken } from './http';
import { loadDirectory, shop, skuFor, yuan } from './platform';
/**
 * 前台商城（Storefront）领域 API 客户端
 */

import type { PublicGroupBuySessionDto } from '../../shared/contracts/commerce.contract';
import type {
  StorefrontCheckoutPreviewDto,
  StorefrontCheckoutPreviewInput,
} from '../../shared/contracts/storefront.contract';
import { getStoredLocale } from '../i18n';
import type { Product } from '../types';
import { session } from './orders.api';

async function quote(id: number | undefined, code: string, signal?: AbortSignal) {
  const token = getAuthToken();
  const payload = { sku: skuFor(id), coupon: code };
  const { price, pricing, collector } = await api(
    z.object({
      price: z.string(),
      collector: z
        .object({
          id: z.uuid(),
          name: z.string(),
          providers: z.array(z.enum(['alipay', 'epay'])).optional(),
          standby: z.boolean(),
        })
        .nullable(),
      pricing: z.object({ discount: z.string() }),
    }),
    token || '',
    token ? '/quote' : '/guest/quote',
    { method: 'POST', body: JSON.stringify(token ? payload : { ...payload, slug: await shop() }), signal }
  );
  return {
    collector,
    total: yuan(price),
    discount: yuan(pricing.discount),
    subtotal: yuan(String(BigInt(price) + BigInt(pricing.discount))),
  };
}

export const storefrontApi = {
  bootstrap: async (_bypassCache = false) => {
    const { bootstrap } = await loadDirectory();
    return { ...bootstrap, announcements: [...(await content()).announcements, ...bootstrap.announcements] };
  },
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
    void shop()
      .then((slug) =>
        api(z.object({ ok: z.literal(true) }), '', '/guest/view', {
          method: 'POST',
          body: JSON.stringify({ slug, sku: skuFor(product.id) }),
        })
      )
      .catch(() => undefined);
    const token = getAuthToken();
    if (!token || product.collector) return { product };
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
  getHelp: async (): Promise<{ articles: HelpArticle[] }> => ({
    articles: (await content()).help_articles,
  }),

  validateCoupon: async (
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
  ) => {
    if (
      context?.spec_id ||
      context?.selected_card_id ||
      (context?.quantity ?? 1) !== 1 ||
      (context?.group_buy_mode && context.group_buy_mode !== 'regular')
    )
      throw new Error('INVALID');
    const result = await quote(context?.product_id, code);
    if (result.subtotal !== subtotal) throw new Error('PRICE_CHANGED');
    return {
      ok: true,
      coupon: { name: code, code },
      collector: result.collector,
      discount_amount: result.discount,
      final_amount: result.total,
    };
  },
  checkoutPreview: async (
    payload: StorefrontCheckoutPreviewInput,
    signal?: AbortSignal
  ): Promise<StorefrontCheckoutPreviewDto> => {
    if (
      (!payload.coupon_code && !payload.use_promo_balance) ||
      payload.quantity !== 1 ||
      payload.spec_id ||
      payload.selected_card_id ||
      (payload.group_buy_mode && payload.group_buy_mode !== 'regular')
    )
      throw new Error('INVALID');
    const coupon = payload.coupon_code;
    const offer = coupon ? await quote(payload.product_id, coupon, signal) : null;
    const preview = payload.use_promo_balance
      ? await api(
          z.object({ price: z.string(), promoAvailable: z.string() }),
          getAuthToken() ?? '',
          '/checkout/preflight',
          { method: 'POST', body: JSON.stringify({ sku: skuFor(payload.product_id), coupon }), signal }
        )
      : null;
    if (offer && preview && offer.total !== yuan(preview.price)) throw new Error('PRICE_CHANGED');
    const total = offer?.total ?? yuan(preview?.price ?? '0');
    const discount = offer?.discount ?? 0,
      subtotal = offer?.subtotal ?? total;
    const promo = preview ? yuan(preview.promoAvailable) : 0;
    if (preview && !promo) throw new Error('BELOW_COST');
    return {
      unit_price: subtotal,
      subtotal,
      coupon_discount: discount,
      coupon_valid: true,
      promo_used_amount: promo,
      total_amount: Number((total - promo).toFixed(2)),
    };
  },
  subscribeRestock: async (payload: { product_id: number; spec_id?: string; email: string }) => {
    const token = session();
    const me = await api(z.object({ email: z.string() }), token, '/auth/me');
    if (payload.spec_id || me.email.toLowerCase() !== payload.email.trim().toLowerCase())
      throw new Error('INVALID');
    const data = await api(z.object({ ok: z.literal(true) }), token, '/restock-alerts', {
      method: 'POST',
      body: JSON.stringify({ sku: skuFor(payload.product_id), subscribe: true, lang: getStoredLocale() }),
    });
    return { ...data, message: '' };
  },
};
