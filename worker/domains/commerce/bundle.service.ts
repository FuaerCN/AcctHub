import { type BundleItemRule, normalizeBundleItems } from '@shared/domain/commerce-modes';
import { resolvePositiveUnitCost, roundCurrency } from '@shared/domain/money';
import type { SQL } from 'drizzle-orm';
import type { Env } from '../../env';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import {
  claimSingleCardAtomic,
  countAvailableCardsForSpecsBatchRepo,
  listCandidateAvailableCards,
} from '../fulfillment/fulfillment.repo';
import { buildLocalOrderDelivery } from '../fulfillment/fulfillment.service';
import {
  executeUpstreamProcurement,
  getCandidateBindingsForSpec,
} from '../upstream/upstream.fulfillment.service';
import {
  type BundleOrderClaimsSnapshot,
  claimBundleChildManualWithSnapshotRepo,
  claimBundleChildSeatWithSnapshotRepo,
  findBundleProductsByIdsRepo,
  incrementBundleProductSalesWithSnapshotRepo,
  initBundleOrderClaimsRepo,
  markBundleOrderClaimsDoneRepo,
  quarantineBundleUpstreamAttemptsRepo,
  readBundleOrderClaimsRepo,
  rollbackBundleOrderClaimsRepo,
} from './commerce.repo';

export interface EnrichedBundleItem extends BundleItemRule {
  title: string;
  available_stock: number;
}

/** 校验套餐子商品配置：严禁自引用、严禁嵌套套餐、严禁跨租户绑定非本站点归属的子商品 */
export async function assertValidBundleItems(
  db: AppDatabase,
  params: {
    ownerAgentId: number;
    selfProductId?: number;
    bundleItems: BundleItemRule[];
  }
): Promise<void> {
  if (params.bundleItems.length === 0) return;
  if (params.selfProductId && params.bundleItems.some((b) => b.product_id === params.selfProductId)) {
    throw Errors.validation('组合套餐不能包含自身作为子商品');
  }
  const childIds = Array.from(new Set(params.bundleItems.map((b) => b.product_id)));
  const rows = await findBundleProductsByIdsRepo(db, childIds);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const item of params.bundleItems) {
    const prod = byId.get(item.product_id);
    if (!prod) {
      throw Errors.validation(`组合套餐子商品 #${item.product_id} 不存在`);
    }
    if (prod.ownerAgentId !== params.ownerAgentId) {
      throw Errors.forbidden(`组合套餐子商品「${prod.title}」不属于当前站点归属，禁止跨租户捆绑`);
    }
    if (normalizeBundleItems(prod.bundleItemsJson).length > 0) {
      throw Errors.validation(`组合套餐子商品「${prod.title}」本身也是套餐，暂不支持嵌套套餐`);
    }
  }
}

/** 批量解析多个组合套餐的子商品名称与可用库存（支持 cards / seats / manual 混合子品并校验租户归属），消除列表场景 N+1 查库 */
export async function resolveBundleStockAndTitlesBatch(
  db: AppDatabase,
  bundlesByProductId: Map<number, BundleItemRule[]>,
  bundleOwnerByProductId?: Map<number, number>
): Promise<Map<number, { maxSets: number; unitCost: number; items: EnrichedBundleItem[] }>> {
  const result = new Map<number, { maxSets: number; unitCost: number; items: EnrichedBundleItem[] }>();
  if (bundlesByProductId.size === 0) return result;

  const allChildIds = Array.from(
    new Set(
      Array.from(bundlesByProductId.values())
        .flat()
        .map((b) => b.product_id)
    )
  );
  if (allChildIds.length === 0) {
    for (const [bundlePid] of bundlesByProductId) {
      result.set(bundlePid, { maxSets: 0, unitCost: 0, items: [] });
    }
    return result;
  }

  const prodRows = await findBundleProductsByIdsRepo(db, allChildIds);
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));
  const specsCache = new Map<number, Array<{ id: string; cost_price?: number | null }>>();
  for (const p of prodRows) {
    specsCache.set(
      p.id,
      safeJsonParse<Array<{ id: string; cost_price?: number | null }>>(p.specsJson || '[]', [])
    );
  }
  const activeCardChildIds = Array.from(
    new Set(prodRows.filter((p) => p.isActive === 1 && (p.stockMode || 'cards') === 'cards').map((p) => p.id))
  );
  const cardCountMap = await countAvailableCardsForSpecsBatchRepo(db, activeCardChildIds);

  for (const [bundlePid, bundleItems] of bundlesByProductId.entries()) {
    if (bundleItems.length === 0) {
      result.set(bundlePid, { maxSets: 0, unitCost: 0, items: [] });
      continue;
    }
    const expectedOwner = bundleOwnerByProductId?.get(bundlePid);
    let maxSets = Number.POSITIVE_INFINITY;
    let unitCostSum = 0;
    const enriched: EnrichedBundleItem[] = [];

    for (const item of bundleItems) {
      const prod = prodMap.get(item.product_id);
      const isNested = prod ? normalizeBundleItems(prod.bundleItemsJson).length > 0 : false;
      const ownerMismatch = expectedOwner !== undefined && prod ? prod.ownerAgentId !== expectedOwner : false;
      if (
        prod?.isActive !== 1 ||
        isNested ||
        ownerMismatch ||
        (bundlePid > 0 && item.product_id === bundlePid)
      ) {
        maxSets = 0;
        enriched.push({
          ...item,
          title: item.title || prod?.title || `#${item.product_id}`,
          available_stock: 0,
        });
        continue;
      }
      const childQty = Math.max(1, item.quantity);
      const childSpecs = specsCache.get(prod.id) ?? [];
      const matchedSpec = childSpecs.find((s) => s.id === item.spec_id) ?? childSpecs[0];
      const childUnitCost = resolvePositiveUnitCost(
        matchedSpec?.cost_price,
        prod.costPrice,
        prod.upstreamCost
      );
      if (childUnitCost !== null) {
        unitCostSum = roundCurrency(unitCostSum + childUnitCost * childQty);
      }

      const mode = prod.stockMode || 'cards';
      const avail =
        mode === 'seats'
          ? Math.max(0, Number(prod.seatTotal || 0) - Number(prod.seatUsed || 0))
          : mode === 'manual' || mode === 'manual_stock'
            ? Math.max(0, Number(prod.manualStock || 0))
            : (cardCountMap.get(`${prod.ownerAgentId}:${item.product_id}:${item.spec_id}`) ?? 0);
      const setsForThis = Math.floor(avail / childQty);
      maxSets = Math.min(maxSets, setsForThis);
      enriched.push({
        ...item,
        title: item.title || prod.title,
        available_stock: avail,
      });
    }

    result.set(bundlePid, {
      maxSets: Number.isFinite(maxSets) ? Math.max(0, maxSets) : 0,
      unitCost: unitCostSum,
      items: enriched,
    });
  }

  return result;
}

/** 批量解析单个组合套餐子商品名称与各子项可用库存，并折算出套餐整体最大可售套数与单套子品总成本 */
export async function resolveBundleStockAndTitles(
  db: AppDatabase,
  bundleItems: BundleItemRule[],
  bundleOwnerAgentId?: number
): Promise<{ maxSets: number; unitCost: number; items: EnrichedBundleItem[] }> {
  if (bundleItems.length === 0) return { maxSets: 0, unitCost: 0, items: [] };
  const ownerMap = bundleOwnerAgentId !== undefined ? new Map([[0, bundleOwnerAgentId]]) : undefined;
  const batch = await resolveBundleStockAndTitlesBatch(db, new Map([[0, bundleItems]]), ownerMap);
  return batch.get(0) ?? { maxSets: 0, unitCost: 0, items: [] };
}

/**
 * 组合套餐原子多商品发卡引擎：
 * - 强制校验子商品激活状态、同租户归属与非嵌套不变式；
 * - 支持 cards（普通卡密 + 循环卡密并发轮询 + 可选上游直采补足）、seats（拼车席位）、manual（手动库存）混合子品；
 * - 任一子商品履约失败时全量回滚本次已认领本地卡密、席位与手动库存，并将已触发的上游直采隔离标记为 bundle_rollback / orphan 供核销，不会出现半套交付或卡死退款。
 */
export async function fulfillBundleCardsAtomically(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    bundleProductId: number;
    bundleOwnerAgentId?: number;
    bundleItems: BundleItemRule[];
    quantity: number;
    contactEmail?: string;
    originUrl?: string;
    allowUpstreamFallback?: boolean;
    guard?: SQL;
    renewLease?: () => Promise<void>;
    alreadyClaimed?: boolean;
    postLocalStock?: (mode: 'cards' | 'seats' | 'manual') => Promise<number | null>;
  }
): Promise<{ ok: true; deliveredLines: string[] } | { ok: false; error: string }> {
  const {
    orderNo,
    bundleProductId,
    bundleOwnerAgentId,
    bundleItems,
    quantity,
    contactEmail = 'bundle@accthub.local',
    originUrl = '',
    allowUpstreamFallback = true,
    guard,
    renewLease,
    alreadyClaimed,
    postLocalStock,
  } = params;
  const priorSnap = await readBundleOrderClaimsRepo(db, orderNo);
  if (priorSnap?.done && priorSnap.sealedPayload) {
    const plain = await readDeliveryPayload(env, orderNo, priorSnap.sealedPayload);
    if (plain) {
      if (postLocalStock && !alreadyClaimed) {
        if ((await postLocalStock('cards')) === null) {
          throw new Error('组合套餐本地库存入账未完成');
        }
      }
      return { ok: true, deliveredLines: plain.split('\n') };
    }
  }
  await rollbackBundleOrderClaimsRepo(db, orderNo, guard);

  const ids = Array.from(new Set(bundleItems.map((b) => b.product_id)));
  const prodRows = await findBundleProductsByIdsRepo(db, ids);
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));

  let snap: BundleOrderClaimsSnapshot = {
    v: 1,
    step: 0,
    done: false,
    seats: [],
    manuals: [],
    sales: [],
  };
  if (!(await initBundleOrderClaimsRepo(db, orderNo, snap, guard))) {
    throw new Error('组合套餐本地库存入账未完成');
  }

  const salesIncrementedIds = new Set<number>();
  let touchedUpstream = false;
  const deliveredLines: string[] = [];

  const rollback = async (reason: string) => {
    await renewLease?.();
    await rollbackBundleOrderClaimsRepo(db, orderNo, guard);
    if (touchedUpstream) {
      await quarantineBundleUpstreamAttemptsRepo(db, orderNo, reason, guard);
    }
  };

  for (const item of bundleItems) {
    const prod = prodMap.get(item.product_id);
    if (prod?.isActive !== 1) {
      const reason = `组合套餐内的子商品 #${item.product_id} 不存在或已下架，已自动取消扣款`;
      await rollback(reason);
      return { ok: false, error: reason };
    }
    if (prod.id === bundleProductId || normalizeBundleItems(prod.bundleItemsJson).length > 0) {
      const reason = `组合套餐子商品「${item.title || prod.title}」配置非法（存在自引用或嵌套），已自动取消扣款`;
      await rollback(reason);
      return { ok: false, error: reason };
    }
    if (bundleOwnerAgentId !== undefined && prod.ownerAgentId !== bundleOwnerAgentId) {
      const reason = `组合套餐子商品「${item.title || prod.title}」存在跨租户越权绑定，已自动取消扣款`;
      await rollback(reason);
      return { ok: false, error: reason };
    }

    const label = item.title || prod.title;
    const need = Math.max(1, item.quantity) * Math.max(1, quantity);
    const mode = prod.stockMode || 'cards';

    if (mode === 'seats') {
      const nextSnap: BundleOrderClaimsSnapshot = {
        ...snap,
        step: snap.step + 1,
        seats: [...snap.seats, [item.product_id, need]],
      };
      const endSeat = await claimBundleChildSeatWithSnapshotRepo(db, {
        orderNo,
        productId: item.product_id,
        quantity: need,
        nextSnapshot: nextSnap,
        guard,
      });
      if (endSeat === null) {
        const reason = `组合套餐子商品「${label}」车队席位不足（需 ${need} 席），已自动取消扣款`;
        await rollback(reason);
        return { ok: false, error: reason };
      }
      snap = nextSnap;
      salesIncrementedIds.add(item.product_id);
      const seatLines = buildLocalOrderDelivery(
        { channel: 'web', orderNo, productId: item.product_id, quantity: need, contactEmail },
        'seats',
        endSeat
      );
      deliveredLines.push(...seatLines.map((l) => `【${label}】${l}`));
      continue;
    }

    if (mode === 'manual' || mode === 'manual_stock') {
      const nextSnap: BundleOrderClaimsSnapshot = {
        ...snap,
        step: snap.step + 1,
        manuals: [...snap.manuals, [item.product_id, need]],
      };
      const ok = await claimBundleChildManualWithSnapshotRepo(db, {
        orderNo,
        productId: item.product_id,
        quantity: need,
        nextSnapshot: nextSnap,
        guard,
      });
      if (!ok) {
        const reason = `组合套餐子商品「${label}」手动库存不足（需 ${need} 件），已自动取消扣款`;
        await rollback(reason);
        return { ok: false, error: reason };
      }
      snap = nextSnap;
      salesIncrementedIds.add(item.product_id);
      const manualLines = buildLocalOrderDelivery(
        { channel: 'web', orderNo, productId: item.product_id, quantity: need, contactEmail },
        'manual'
      );
      deliveredLines.push(...manualLines.map((l) => `【${label}】${l}`));
      continue;
    }

    const candidates = await listCandidateAvailableCards(
      db,
      item.product_id,
      item.spec_id,
      Math.max(need + 10, need * 2),
      prod.ownerAgentId,
      orderNo
    );
    const loopCandidates: Array<{ id: number; cardContent: string }> = [];
    const itemLines: string[] = [];

    for (const card of candidates) {
      if (itemLines.length >= need) break;
      if (Number(card.isLoop || 0) === 1) {
        loopCandidates.push(card);
        continue;
      }
      const cred = await readStoredCredential(env, card.cardContent, INVENTORY_CREDENTIAL_SCOPE);
      const claimed = await claimSingleCardAtomic(db, card.id, orderNo, guard);
      if (claimed) {
        itemLines.push(`【${label}】${cred}`);
      }
    }

    if (itemLines.length < need && loopCandidates.length > 0) {
      const needLoop = need - itemLines.length;
      const nextSnap: BundleOrderClaimsSnapshot = {
        ...snap,
        step: snap.step + 1,
        sales: [...snap.sales, [item.product_id, needLoop]],
      };
      const endSales = await incrementBundleProductSalesWithSnapshotRepo(db, {
        orderNo,
        productId: item.product_id,
        quantity: needLoop,
        nextSnapshot: nextSnap,
        guard,
      });
      if (endSales === null) {
        throw new Error('组合套餐本地库存入账未完成');
      }
      snap = nextSnap;
      salesIncrementedIds.add(item.product_id);
      const startOffset = Math.max(0, endSales - needLoop);
      for (let i = 0; i < needLoop; i++) {
        const lc = loopCandidates[(startOffset + i) % loopCandidates.length];
        const cred = await readStoredCredential(env, lc.cardContent, INVENTORY_CREDENTIAL_SCOPE);
        itemLines.push(`【${label}】${cred}`);
      }
    }

    if (itemLines.length < need && allowUpstreamFallback && prod.ownerAgentId === 0) {
      const shortfall = need - itemLines.length;
      const bindings = await getCandidateBindingsForSpec(env, item.product_id, item.spec_id, shortfall);
      if (bindings.length > 0) {
        touchedUpstream = true;
        const upRes = await executeUpstreamProcurement(env, {
          localOrderNo: orderNo,
          productId: item.product_id,
          specId: item.spec_id,
          quantity: shortfall,
          contactEmail,
          originUrl,
          purpose: 'order_fulfill',
          guard,
          renewLease,
        });
        if (upRes.status === 'delivered' && upRes.cards.length >= shortfall) {
          for (const c of upRes.cards.slice(0, shortfall)) {
            itemLines.push(`【${label}】${c}`);
          }
        } else {
          const reason = `组合套餐子商品「${label}」上游直采未即时出卡（${upRes.errorMessage || upRes.status}），已自动回滚全套库存并取消扣款`;
          await rollback(reason);
          return { ok: false, error: reason };
        }
      }
    }

    if (itemLines.length < need) {
      const reason = `组合套餐子商品「${label}」库存不足（需 ${need} 件，实际仅剩 ${itemLines.length} 件），已自动取消扣款`;
      await rollback(reason);
      return { ok: false, error: reason };
    }

    deliveredLines.push(...itemLines);
  }

  const recordSalesForRemainingItems = async (includeParent: boolean) => {
    if (includeParent) {
      const nextParentSnap: BundleOrderClaimsSnapshot = {
        ...snap,
        step: snap.step + 1,
        sales: [...snap.sales, [bundleProductId, quantity]],
      };
      if (
        (await incrementBundleProductSalesWithSnapshotRepo(db, {
          orderNo,
          productId: bundleProductId,
          quantity,
          nextSnapshot: nextParentSnap,
          guard,
        })) === null
      ) {
        throw new Error('组合套餐本地库存入账未完成');
      }
      snap = nextParentSnap;
    }
    for (const item of bundleItems) {
      if (!salesIncrementedIds.has(item.product_id)) {
        const childSalesQty = item.quantity * quantity;
        const nextChildSnap: BundleOrderClaimsSnapshot = {
          ...snap,
          step: snap.step + 1,
          sales: [...snap.sales, [item.product_id, childSalesQty]],
        };
        if (
          (await incrementBundleProductSalesWithSnapshotRepo(db, {
            orderNo,
            productId: item.product_id,
            quantity: childSalesQty,
            nextSnapshot: nextChildSnap,
            guard,
          })) === null
        ) {
          throw new Error('组合套餐本地库存入账未完成');
        }
        snap = nextChildSnap;
      }
    }
  };

  if (postLocalStock && !alreadyClaimed) {
    if ((await postLocalStock('cards')) === null) {
      await rollback('组合套餐本地库存入账未完成');
      throw new Error('组合套餐本地库存入账未完成');
    }
    await recordSalesForRemainingItems(false);
  } else if (!alreadyClaimed) {
    await recordSalesForRemainingItems(true);
  }

  const sealedPayload = await sealDeliveryPayload(env, orderNo, deliveredLines.join('\n'));
  const markedDone = await markBundleOrderClaimsDoneRepo(
    db,
    orderNo,
    {
      ...snap,
      step: snap.step + 1,
      done: true,
      sealedPayload,
    },
    guard
  );
  if (!markedDone) {
    throw new Error('组合套餐本地库存入账未完成');
  }
  return { ok: true, deliveredLines };
}
