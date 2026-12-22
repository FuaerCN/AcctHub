import { addMoney, discountDisplay, roundCurrency, subMoney } from '@shared/domain/money';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import { readWalletEvent, type WalletGuard, walletEventKey } from '../account/wallet-event.repo';
import {
  type AgentLineageNode,
  getAgentLineageNodeRepo,
  loadAgentLineageChainRepo,
  readSignupPlatformFeePctRepo,
} from './settlement.repo';
import {
  type CommissionPosting,
  listPostedCommissions,
  postAgentCommissions,
} from './settlement-posting.repo';

export type { AgentLineageNode };

/**
 * 加载代理节点及其相对主站原价的生效拿货折率。
 * 关联查询父代理折率，动态强制 effectiveRate >= parentRate，防止上下级折率倒挂。
 */
export async function getAgentLineageNode(env: Env, agentId: number): Promise<AgentLineageNode | null> {
  return getAgentLineageNodeRepo(createDb(env.DB), agentId);
}

/**
 * 实时递归结算整条代理供应链分润（全量批量查询 + 资金守恒 + 精度对齐）：
 * 1) 资金守恒约束：订单用券导致实付降低时按实付比例缩减分润基数，且全链总派发不超过买家实付总额；
 * 2) 封禁防越级吞并：若中间某级代理处于非 active 状态，冻结其极差留归平台并照常下推折率水位；
 * 3) B2B 批采精度对齐：传入 unitMainPrice 时，按逐级批发单价 * 数量计算级差，消除 1 分钱舍入漂移。
 */
export async function settleRecursiveOrderProfits(params: {
  env: Env;
  orderNo: string;
  sellingAgentId: number;
  baseMainTotal: number;
  totalAmount: number;
  mode: 'retail' | 'b2b_api';
  guard?: WalletGuard;
  unitMainPrice?: number;
  quantity?: number;
}): Promise<{ sellerProfit: number; totalSettledToChain: number }> {
  const { env, orderNo, sellingAgentId, baseMainTotal, totalAmount, mode, unitMainPrice, quantity } = params;
  const db = createDb(env.DB);
  const existing = await readWalletEvent(db, walletEventKey('order-commissions', orderNo));
  const previous = await listPostedCommissions(db, orderNo);
  const sellerPaid = previous.find(
    (entry) => entry.rewardType === 'direct_sale' && entry.beneficiaryAgentId === sellingAgentId
  );
  if (existing) return { sellerProfit: sellerPaid?.amount ?? 0, totalSettledToChain: existing.amount };

  const chain = await loadAgentLineageChainRepo(db, sellingAgentId, 16);
  if (!chain) return { sellerProfit: 0, totalSettledToChain: 0 };

  const { seller, ancestors } = chain;
  const postings: CommissionPosting[] = [];
  const posted = new Map(
    previous.map((entry) => [`${entry.beneficiaryAgentId}:${entry.rewardType}`, entry.amount])
  );

  const useUnitPricing =
    mode === 'b2b_api' &&
    typeof unitMainPrice === 'number' &&
    Number.isFinite(unitMainPrice) &&
    unitMainPrice > 0;
  const resolvedQty = useUnitPricing
    ? quantity && quantity > 0
      ? quantity
      : Math.max(1, Math.round(baseMainTotal / unitMainPrice))
    : 1;

  const sellerDiscountRate = Number(seller.discount_rate);
  const sellerCostTotal = useUnitPricing
    ? roundCurrency(roundCurrency(unitMainPrice * sellerDiscountRate) * resolvedQty)
    : roundCurrency(baseMainTotal * sellerDiscountRate);
  let sellerProfit = 0;
  let totalSettledToChain = 0;

  if (mode === 'retail' && seller.status === 'active') {
    sellerProfit = sellerPaid?.amount ?? Math.max(0, subMoney(totalAmount, sellerCostTotal));
    totalSettledToChain = sellerProfit;
    if (!sellerPaid) {
      postings.push({
        orderNo,
        userId: seller.user_id,
        beneficiaryAgentId: seller.id,
        sourceAgentId: seller.id,
        hopDistance: 0,
        rewardType: 'direct_sale',
        amount: sellerProfit,
        revenue: totalAmount,
        walletNote: `分站零售订单利润入账（${orderNo}）`,
        note: `直营分站利润实时入账（卖价 ¥${totalAmount.toFixed(2)} − ${discountDisplay(sellerDiscountRate).zhFold}折拿货底价 ¥${sellerCostTotal.toFixed(2)}）`,
      });
    }
  }

  const ratioScale = sellerCostTotal > 0 && totalAmount < sellerCostTotal ? totalAmount / sellerCostTotal : 1;
  const effectiveBaseTotal =
    ratioScale < 1 ? roundCurrency(baseMainTotal * ratioScale) : roundCurrency(baseMainTotal);

  let childCostRate = sellerDiscountRate;
  let prevWholesaleCost = sellerCostTotal;

  for (let i = 0; i < ancestors.length; i++) {
    const anc = ancestors[i];
    const hop = i + 1;
    const ancWholesaleCost = useUnitPricing
      ? roundCurrency(roundCurrency(unitMainPrice * anc.discount_rate) * resolvedQty)
      : 0;

    if (anc.status !== 'active') {
      if (anc.discount_rate < childCostRate) {
        childCostRate = anc.discount_rate;
        if (useUnitPricing) {
          prevWholesaleCost = Math.min(prevWholesaleCost, ancWholesaleCost);
        }
      }
      continue;
    }

    if (anc.discount_rate < childCostRate - 0.0001) {
      const spreadRate = Number((childCostRate - anc.discount_rate).toFixed(4));
      let rawSpreadAmt: number;
      if (useUnitPricing) {
        const rawDiff = Math.max(0, subMoney(prevWholesaleCost, ancWholesaleCost));
        rawSpreadAmt = ratioScale < 1 ? roundCurrency(rawDiff * ratioScale) : rawDiff;
        prevWholesaleCost = ancWholesaleCost;
      } else {
        rawSpreadAmt = roundCurrency(effectiveBaseTotal * spreadRate);
      }

      const maxRemainingPool = Math.max(0, subMoney(totalAmount, totalSettledToChain));
      const rewardType = mode === 'b2b_api' ? 'b2b_wholesale_spread' : 'differential_override';
      const previousReward = posted.get(`${anc.id}:${rewardType}`);
      const spreadAmt = previousReward ?? Math.min(rawSpreadAmt, maxRemainingPool);
      childCostRate = anc.discount_rate;

      if (spreadAmt > 0) {
        const label = mode === 'b2b_api' ? '下级 API 批采差价' : `第 ${hop} 级下线分站差价`;
        if (previousReward === undefined) {
          postings.push({
            orderNo,
            userId: anc.user_id,
            beneficiaryAgentId: anc.id,
            sourceAgentId: seller.id,
            hopDistance: hop,
            rewardType,
            amount: spreadAmt,
            revenue: 0,
            walletNote: `下级供货极差利润入账（${orderNo}）`,
            note: `${label}实时入账（${discountDisplay(anc.discount_rate).zhFold}折供货差 ${Number((spreadRate * 100).toFixed(2))}%）`,
          });
        }

        totalSettledToChain = addMoney(totalSettledToChain, spreadAmt);
      }
    }
  }

  const result = await postAgentCommissions(db, {
    orderNo,
    postings,
    amount: totalSettledToChain,
    guard: params.guard,
  });
  if (!result.applied) {
    if (result.amount === null) throw new Error(`订单分润未提交（${orderNo}）`);
    const committed = await listPostedCommissions(db, orderNo);
    sellerProfit =
      committed.find(
        (entry) => entry.rewardType === 'direct_sale' && entry.beneficiaryAgentId === sellingAgentId
      )?.amount ?? 0;
  }
  return { sellerProfit, totalSettledToChain: result.amount ?? 0 };
}

/** 结算下级代理开户/晋级费用至直属上级代理钱包余额（仅限 status === 'active' 的正常上级，支持幂等 refNo） */
export async function settleTierUpgradeFeeToParent(params: {
  env: Env;
  parentAgentId: number;
  childAgentId: number;
  feeAmount: number;
  tierName: string;
  childSlug: string;
  ledgerRefNo: string;
  guard?: WalletGuard;
}): Promise<{ parentIncome: number; platformCut: number; platformFeePct: number }> {
  const { env, parentAgentId, childAgentId, feeAmount, tierName, childSlug, ledgerRefNo } = params;
  const db = createDb(env.DB);
  const parent = await getAgentLineageNodeRepo(db, parentAgentId);
  if (parent?.status !== 'active' || feeAmount <= 0) {
    return { parentIncome: 0, platformCut: 0, platformFeePct: 0 };
  }

  const platformFeePct = await readSignupPlatformFeePctRepo(db);
  const platformCut = roundCurrency((feeAmount * platformFeePct) / 100);
  const parentIncome = Math.max(0, subMoney(feeAmount, platformCut));

  const note =
    platformFeePct > 0
      ? `直属下级分站「@${childSlug}」开通/升级「${tierName}」开户费（实付 ¥${feeAmount.toFixed(2)}，平台抽成 ${platformFeePct}%，到账 ¥${parentIncome.toFixed(2)}）`
      : `直属下级分站「@${childSlug}」开通/升级「${tierName}」开户费 100% 实时入账`;

  const prior = (await listPostedCommissions(db, ledgerRefNo)).find(
    (entry) => entry.rewardType === 'tier_upgrade_fee'
  );
  const result = prior
    ? { amount: prior.amount }
    : await postAgentCommissions(db, {
        orderNo: ledgerRefNo,
        amount: parentIncome,
        upgrade: true,
        guard: params.guard,
        postings: [
          {
            orderNo: ledgerRefNo,
            userId: parent.user_id,
            beneficiaryAgentId: parent.id,
            sourceAgentId: childAgentId,
            hopDistance: 1,
            rewardType: 'tier_upgrade_fee',
            amount: parentIncome,
            revenue: 0,
            walletNote: `直属下级分站「@${childSlug}」开通/升级「${tierName}」开户费入账`,
            note,
          },
        ],
      });

  if (result.amount === null) throw new Error(`代理升级分润未提交（${ledgerRefNo}）`);
  return {
    parentIncome: result.amount,
    platformCut: subMoney(feeAmount, result.amount),
    platformFeePct,
  };
}

/** 统一分发平台代收订单的分润结算（私有商品强制分站直收，严禁进入主站资金流水与钱包结算） */
export async function settleOrderProfitDispatch(params: {
  env: Env;
  orderNo: string;
  productOwnerAgentId: number;
  buyerWholesaleAgentId: number;
  sellingAgentId: number;
  baseMainTotal: number;
  totalAmount: number;
  guard?: WalletGuard;
  unitMainPrice?: number;
  quantity?: number;
}): Promise<number> {
  // 反洗钱合规红线：分站私有商品资金不经主站收款账户，不会向平台钱包或代理余额入账
  if (params.productOwnerAgentId > 0) {
    return 0;
  }
  if (params.buyerWholesaleAgentId > 0) {
    const settled = await settleRecursiveOrderProfits({
      env: params.env,
      orderNo: params.orderNo,
      sellingAgentId: params.buyerWholesaleAgentId,
      baseMainTotal: params.baseMainTotal,
      totalAmount: params.totalAmount,
      mode: 'b2b_api',
      guard: params.guard,
      unitMainPrice: params.unitMainPrice,
      quantity: params.quantity,
    });
    return settled.totalSettledToChain;
  }
  if (params.sellingAgentId > 0) {
    const settled = await settleRecursiveOrderProfits({
      env: params.env,
      orderNo: params.orderNo,
      sellingAgentId: params.sellingAgentId,
      baseMainTotal: params.baseMainTotal,
      totalAmount: params.totalAmount,
      mode: 'retail',
      guard: params.guard,
    });
    return settled.totalSettledToChain;
  }
  return 0;
}
