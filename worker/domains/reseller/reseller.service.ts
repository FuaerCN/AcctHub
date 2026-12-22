import { resolvePositiveUnitCost } from '@shared/domain/money';
import { buildWarrantySummaryTemplate, normalizeWarrantyType, roundCurrency } from '@shared/index';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import { readDeliveryPayload, sealDeliveryPayload } from '../../infra/credential-storage';
import { generateBizNo, sha256Hex } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { getUserBalance } from '../account/wallet.repo';
import { settleRecursiveOrderProfits } from '../agent/settlement.service';
import { checkSpecAvailability, executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import { postBalanceOrderStock } from '../orders/orders.balance-recovery.repo';
import {
  claimOrderSlotAtomic,
  finalizeProcessingOrderCas,
  findActiveProductForOrder,
  releaseAbortedOrderSlotRepo,
} from '../orders/orders.repo';
import {
  balanceOrderActive,
  completeImmediateOrderAbort,
  postBalanceOrderDebit,
  renewBalanceOrder,
  requestImmediateOrderAbort,
} from '../orders/orders.wallet.repo';
import { evaluateB2bResellerRiskGate } from '../risk/risk.service';
import {
  type ActiveResellerAgent,
  findResellerIdempotentOrder,
  findResellerOrderByNo,
} from './reseller.repo';

export {
  authenticateResellerKey,
  computeResellerHmacHex,
  type ResellerAuthResult,
  resetResellerNonceCacheForTest,
} from './reseller.auth';
export { getResellerCompatCatalog, listResellerProducts } from './reseller.catalog.service';

/** 校验并归一化 B2B 批采 customer_ref（兼容邮箱与客户参考号，限制长度且禁止控制字符与危险标签字符）。 */
export function normalizeResellerCustomerRef(
  raw: unknown,
  fallbackEmail: string
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: fallbackEmail };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'customer_ref must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: fallbackEmail };
  }
  if (trimmed.length > 120) {
    return { ok: false, error: 'customer_ref exceeds 120 characters' };
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 明确拦截 ASCII 控制字符防止日志/邮件头注入
  if (/[\u0000-\u001F\u007F]/.test(trimmed) || /[<>"'`]/.test(trimmed)) {
    return { ok: false, error: 'Invalid customer_ref format' };
  }
  return { ok: true, value: trimmed };
}

async function buildIdempotentReplayResponse(
  env: Env,
  dup: NonNullable<Awaited<ReturnType<typeof findResellerIdempotentOrder>>>,
  agent: ActiveResellerAgent
) {
  const dupCards = (
    dup.status === 'delivered' ? await readDeliveryPayload(env, dup.orderNo, dup.deliveredPayload || '') : ''
  )
    .split('\n')
    .filter(Boolean);
  return {
    status: 200,
    body: {
      ok: true,
      idempotent: true,
      order_no: dup.orderNo,
      status: dup.status,
      tier_name: agent.tierName,
      discount_rate: agent.tierDiscountRate,
      unit_wholesale_price: Number(dup.unitPrice),
      total_deducted:
        dup.status === 'processing' ? null : dup.status === 'refunded' ? 0 : Number(dup.totalAmount),
      remaining_balance: agent.balance,
      cards: dupCards,
      order: {
        order_no: dup.orderNo,
        status: dup.status,
        product_id: dup.productId,
        spec_id: dup.specId,
        quantity: dup.quantity,
        unit_price: dup.unitPrice,
        total_amount: dup.totalAmount,
      },
    },
  };
}

export async function getResellerOrderStatus(
  env: Env,
  agent: ActiveResellerAgent,
  lookup: { orderNo?: string; idempotencyKey?: string }
) {
  if (!lookup.orderNo && !lookup.idempotencyKey) {
    return { status: 400, body: { error: 'order_no or idempotency_key is required' } };
  }
  const db = createDb(env.DB);
  const row = lookup.orderNo
    ? await findResellerOrderByNo(db, agent.id, lookup.orderNo)
    : await findResellerIdempotentOrder(db, agent.id, `b2b:${agent.id}:${lookup.idempotencyKey}`);
  if (!row) return { status: 404, body: { error: 'Order not found' } };
  const latestBalance = await getUserBalance(db, agent.userId);
  return buildIdempotentReplayResponse(env, row, { ...agent, balance: latestBalance });
}

/** 构造代理余额与折扣信息响应 */
export function buildResellerBalancePayload(agent: ActiveResellerAgent) {
  return {
    agent_slug: agent.slug,
    brand_name: agent.brandName,
    tier_name: agent.tierName,
    tier_discount_rate: agent.tierDiscountRate,
    balance: agent.balance,
    total_recharged: agent.totalRecharged,
    total_commission: agent.totalCommission,
  };
}

/** B2B 批采自动出卡下单（先抢占订单槽位 + 幂等防重 + CAS 余额扣款 + 延迟分润 + 竞态保护） */
export async function createResellerOrder(
  env: Env,
  agent: ActiveResellerAgent,
  body: {
    product_id?: number | string;
    spec_id?: string;
    quantity?: number | string;
    customer_ref?: unknown;
    idempotency_key?: string;
    out_trade_no?: string;
  },
  headerIdemKey: string | undefined,
  originUrl: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (body.product_id === undefined || body.product_id === null || body.product_id === '') {
    return { status: 400, body: { error: 'product_id is required' } };
  }
  const productId = Number(body.product_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    return { status: 400, body: { error: 'product_id must be a positive integer' } };
  }

  const rawQty = body.quantity === undefined ? 1 : Number(body.quantity);
  if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 20) {
    return { status: 400, body: { error: 'quantity must be an integer between 1 and 20' } };
  }
  const qty = rawQty;

  const customerRefRes = normalizeResellerCustomerRef(body.customer_ref, agent.ownerEmail);
  if (!customerRefRes.ok) {
    return { status: 400, body: { error: customerRefRes.error } };
  }
  const contactEmail = customerRefRes.value;

  const db = createDb(env.DB);
  const rawIdemKey = (body.idempotency_key || body.out_trade_no || headerIdemKey || '').trim();
  if (rawIdemKey.length > 64) {
    return { status: 400, body: { error: 'Idempotency key exceeds 64 characters' } };
  }
  const scopedIdemKey = rawIdemKey ? `b2b:${agent.id}:${rawIdemKey}` : null;
  const requestedSpec = typeof body.spec_id === 'string' ? body.spec_id.trim() : '';
  const requestDigest = scopedIdemKey
    ? await sha256Hex(JSON.stringify([productId, requestedSpec, qty, contactEmail]))
    : null;

  const replay = async (dup: NonNullable<Awaited<ReturnType<typeof findResellerIdempotentOrder>>>) => {
    let matches = false;
    if (dup.resellerRequestDigest) {
      if (dup.resellerRequestDigest === requestDigest) {
        matches = true;
      } else if (scopedIdemKey && (!requestedSpec || requestedSpec === dup.specId)) {
        // 兼容首次省略 spec_id、重放传入相同默认 spec_id 的幂等请求
        const emptySpecDigest = await sha256Hex(JSON.stringify([productId, '', qty, contactEmail]));
        const explicitSpecDigest = await sha256Hex(
          JSON.stringify([productId, dup.specId, qty, contactEmail])
        );
        matches =
          dup.resellerRequestDigest === emptySpecDigest || dup.resellerRequestDigest === explicitSpecDigest;
      }
    } else {
      matches =
        dup.productId === productId &&
        dup.quantity === qty &&
        dup.contactEmail === contactEmail &&
        (!requestedSpec || requestedSpec === dup.specId);
    }
    if (!matches) {
      return { status: 409, body: { error: 'Idempotency key was already used with a different order' } };
    }
    if (dup.status === 'processing') {
      if (await completeImmediateOrderAbort(db, dup.orderNo)) {
        const refunded = await findResellerOrderByNo(db, agent.id, dup.orderNo);
        if (refunded) {
          return buildIdempotentReplayResponse(env, refunded, {
            ...agent,
            balance: await getUserBalance(db, agent.userId),
          });
        }
      }
      return { status: 409, body: { error: 'Duplicate request is currently processing' } };
    }
    return buildIdempotentReplayResponse(env, dup, {
      ...agent,
      balance: await getUserBalance(db, agent.userId),
    });
  };
  if (scopedIdemKey) {
    const dup = await findResellerIdempotentOrder(db, agent.id, scopedIdemKey);
    if (dup) return replay(dup);
  }

  const product = await findActiveProductForOrder(db, productId);
  if (!product) return { status: 404, body: { error: 'Product not found' } };
  const hasBundle = Boolean(
    product.bundleItemsJson && product.bundleItemsJson !== '[]' && product.bundleItemsJson.trim() !== ''
  );
  if (
    product.ownerAgentId !== 0 ||
    product.deliveryType === 'api_key' ||
    Number(product.isHidden || 0) === 1 ||
    (product.accessPassword || '').trim() ||
    hasBundle
  ) {
    return { status: 404, body: { error: 'Product not found' } };
  }

  const tierDiscount = agent.tierDiscountRate;
  const specs = safeJsonParse<ProductSpec[]>(product.specsJson || '[]', []);
  const matchedSpec = specs.find((s) => s.id === requestedSpec);
  if (requestedSpec && !matchedSpec && !(specs.length === 0 && requestedSpec === 'default')) {
    return { status: 400, body: { error: 'Invalid spec_id for product' } };
  }
  const spec = matchedSpec || specs[0] || { id: 'default', name: '标准版', price: Number(product.basePrice) };

  const baseMainTotal = roundCurrency(spec.price * qty);
  const unitPrice = roundCurrency(spec.price * tierDiscount);
  const totalAmount = roundCurrency(unitPrice * qty);

  const stockMode = product.stockMode || 'cards';
  const deliveryType = product.deliveryType || 'auto';
  const availability = await checkSpecAvailability(env, {
    productId: product.id,
    productOwnerAgentId: 0,
    spec,
    specsCount: specs.length,
    quantity: qty,
    stockMode,
    deliveryType,
    manualStock: Number(product.manualStock || 0),
    seatTotal: Number(product.seatTotal || 5),
    seatUsed: Number(product.seatUsed || 0),
  });
  if (!availability.available) {
    return { status: 409, body: { error: availability.errorMessage || 'Insufficient stock' } };
  }

  const b2bRisk = await evaluateB2bResellerRiskGate(env, db, {
    agentSlug: agent.slug,
    contactEmail,
    totalAmount,
    quantity: qty,
    unitCost: resolvePositiveUnitCost(spec.cost_price, product.costPrice, product.upstreamCost),
    usesUpstream:
      availability.forceUpstreamOnly || (stockMode === 'cards' && availability.localCardAvail < qty),
  });
  if (!b2bRisk.ok) {
    return { status: b2bRisk.status, body: { error: b2bRisk.error } };
  }

  const snapWarrantyType = normalizeWarrantyType(product.warrantyType);
  const snapWarrantyDays = Math.max(
    0,
    Math.floor(Number(product.warrantyDays ?? (snapWarrantyType === 'none' ? 0 : 30)))
  );
  const snapWarrantySummary =
    (product.warrantySummary || '').trim() ||
    buildWarrantySummaryTemplate(snapWarrantyType, snapWarrantyDays);
  // 在扣款和上游下单前，用数据库唯一索引原子抢占 processing 占位单
  let orderNo = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidateNo = generateBizNo('B2B');
    const claim = await claimOrderSlotAtomic(db, {
      orderNo: candidateNo,
      idempotencyKey: scopedIdemKey,
      resellerRequestDigest: requestDigest,
      userId: agent.userId,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail,
      productId: product.id,
      productOwnerAgentId: 0,
      productTitle: product.title,
      specId: spec.id,
      specName: spec.name,
      quantity: qty,
      unitPrice,
      totalAmount,
      commissionAmount: 0,
      paymentMethod: 'balance',
      channel: 'reseller_api',
      status: 'processing',
      deliveredPayload: '',
      warrantyType: snapWarrantyType,
      warrantyDays: snapWarrantyDays,
      warrantySummary: snapWarrantySummary,
    });
    if (claim.claimed) {
      orderNo = candidateNo;
      break;
    }
    if (claim.reason === 'idempotency' && scopedIdemKey) {
      const dup = await findResellerIdempotentOrder(db, agent.id, scopedIdemKey);
      if (dup) return replay(dup);
      return { status: 409, body: { error: 'Duplicate request is currently processing' } };
    }
  }
  if (!orderNo) return { status: 409, body: { error: 'Order allocation conflict, please retry' } };

  const rollback = async () => {
    await requestImmediateOrderAbort(db, orderNo);
    await releaseAbortedOrderSlotRepo(db, orderNo, 'processing').catch(() => undefined);
  };
  const deducted = await postBalanceOrderDebit(db, {
    orderNo,
    userId: agent.userId,
    amount: totalAmount,
    note: `API 批采「${product.title} (${spec.name}) × ${qty}」`,
  }).catch(async (error: unknown) => {
    await rollback();
    throw error;
  });
  if (!deducted) {
    await releaseAbortedOrderSlotRepo(db, orderNo, 'processing').catch(() => undefined);
    const latestBal = await getUserBalance(db, agent.userId);
    return {
      status: 402,
      body: { error: `Insufficient agent balance. Required ¥${totalAmount}, available ¥${latestBal}` },
    };
  }
  const guard = totalAmount > 0 ? balanceOrderActive(db, orderNo) : undefined;
  const renewLease = guard ? () => renewBalanceOrder(db, orderNo) : undefined;

  let fulfill: Awaited<ReturnType<typeof executeUnifiedFulfillment>>;
  try {
    fulfill = await executeUnifiedFulfillment(env, {
      orderNo,
      channel: 'reseller_api',
      paymentMethod: 'balance',
      productId: product.id,
      productOwnerAgentId: 0,
      productTitle: product.title,
      spec,
      specsCount: specs.length,
      quantity: qty,
      stockMode,
      deliveryType,
      contactEmail,
      totalAmount,
      originUrl,
      availability,
      guard,
      renewLease,
      postLocalStock: guard
        ? (mode) =>
            postBalanceOrderStock(db, orderNo, {
              productId: product.id,
              quantity: qty,
              mode,
              guard,
            })
        : undefined,
    });
  } catch (err) {
    await rollback();
    throw err;
  }

  if (!fulfill.ok) {
    await rollback();
    return {
      status: 409,
      body: { error: fulfill.conflictError || 'Insufficient stock, balance refunded.' },
    };
  }

  // 延迟分润防护：仅在明确交付(delivered)或人工接单(paid)时结算上级极差，upstream_pending 延后至出卡时结算
  let commissionAmount = 0;
  if (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') {
    const settlement = await settleRecursiveOrderProfits({
      env,
      orderNo,
      sellingAgentId: agent.id,
      baseMainTotal,
      totalAmount,
      mode: 'b2b_api',
      guard,
      unitMainPrice: spec.price,
      quantity: qty,
    });
    commissionAmount = settlement.totalSettledToChain;
  }

  const deliveredPayload = fulfill.deliveredLines.join('\n');
  const casRes = await finalizeProcessingOrderCas(
    db,
    orderNo,
    {
      commissionAmount,
      status: fulfill.orderStatus,
      deliveredPayload: await sealDeliveryPayload(env, orderNo, deliveredPayload),
      fulfillmentSource: fulfill.fulfillmentSource,
      upstreamSourceId: fulfill.upstreamSourceId,
      upstreamOrderNo: fulfill.upstreamOrderNo,
      upstreamCostTotal: fulfill.upstreamCostTotal,
      upstreamStatus: fulfill.upstreamStatus,
      upstreamError: fulfill.upstreamError,
    },
    guard ? { guard, clearStock: true } : undefined
  );
  if (guard && !casRes.updated && casRes.current?.status === 'processing') {
    return { status: 409, body: { error: 'Order recovery is in progress' } };
  }

  // 抢跑防护：若上游回调已在几毫秒内先一步交付，直接使用最新终态与卡密
  const finalStatus = casRes.updated ? fulfill.orderStatus : casRes.current?.status || fulfill.orderStatus;
  const finalCards =
    finalStatus !== 'delivered'
      ? []
      : casRes.updated
        ? fulfill.deliveredLines
        : (await readDeliveryPayload(env, orderNo, casRes.current?.deliveredPayload || ''))
            .split('\n')
            .filter(Boolean);

  bumpEdgeCacheVersion({ scope: 'catalog' });
  const remainingBalance = await getUserBalance(db, agent.userId);

  return {
    status: 200,
    body: {
      ok: true,
      order_no: orderNo,
      status: finalStatus,
      tier_name: agent.tierName,
      discount_rate: tierDiscount,
      unit_wholesale_price: unitPrice,
      total_deducted: finalStatus === 'refunded' ? 0 : totalAmount,
      remaining_balance: remainingBalance,
      cards: finalCards,
      order: {
        order_no: orderNo,
        status: finalStatus,
        product_id: product.id,
        spec_id: spec.id,
        quantity: qty,
        unit_price: unitPrice,
        total_amount: totalAmount,
      },
    },
  };
}
