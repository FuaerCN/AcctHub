import type { AdminProductRow } from './admin.types';

export interface DiscountLossRow {
  productId: number;
  title: string;
  specName: string;
  sell: number;
  cost: number;
  agentPrice: number;
  loss: number;
}

export interface NewTierDraft {
  code: string;
  name: string;
  level_rank: number;
  min_recharge: number;
  discount_rate: number;
  commission_rate: number;
  sub_override_rate: number;
  max_sub_agents: number;
  badge_color: string;
}

export function createDiscountLossEvaluator(products: AdminProductRow[], startingPriceLabel: string) {
  const activeProducts = products.filter((p) => p.is_active);
  let maxCostRatio = 0;
  for (const p of activeProducts) {
    const bc = Number(p.cost_price ?? p.upstream_cost ?? 0);
    if (bc > 0 && p.base_price > 0) maxCostRatio = Math.max(maxCostRatio, bc / p.base_price);
    for (const s of p.specs || []) {
      const sc = Number(s.cost_price || 0);
      if (sc > 0 && s.price > 0) maxCostRatio = Math.max(maxCostRatio, sc / s.price);
    }
  }
  const safeMinDiscount = maxCostRatio > 0 ? Math.min(1, Math.ceil(maxCostRatio * 100 - 1e-9) / 100) : 0.1;

  const check = (discountRate: number): DiscountLossRow[] => {
    const losses: DiscountLossRow[] = [];
    if (!Number.isFinite(discountRate) || discountRate <= 0) return losses;
    for (const p of activeProducts) {
      const bc = Number(p.cost_price ?? p.upstream_cost ?? 0);
      if (bc > 0 && p.base_price > 0) {
        const ap = Number((p.base_price * discountRate).toFixed(2));
        if (ap + 0.001 < bc) {
          losses.push({
            productId: p.id,
            title: p.title,
            specName: startingPriceLabel,
            sell: p.base_price,
            cost: bc,
            agentPrice: ap,
            loss: Number((bc - ap).toFixed(2)),
          });
        }
      }
      for (const s of p.specs || []) {
        const sc = Number(s.cost_price || 0);
        if (sc > 0 && s.price > 0) {
          const ap = Number((s.price * discountRate).toFixed(2));
          if (ap + 0.001 < sc) {
            losses.push({
              productId: p.id,
              title: p.title,
              specName: s.name || s.id,
              sell: s.price,
              cost: sc,
              agentPrice: ap,
              loss: Number((sc - ap).toFixed(2)),
            });
          }
        }
      }
    }
    return losses;
  };

  return { safeMinDiscount, check };
}
