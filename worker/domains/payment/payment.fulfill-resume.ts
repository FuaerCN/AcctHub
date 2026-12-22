import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import type { ProductRow } from '../../db/schema/index';
import type { Env } from '../../env';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  readStoredCredential,
} from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import {
  listAvailableLoopCardsForSpecRepo,
  readBundleOrderClaimsRepo,
  rollbackBundleOrderClaimsRepo,
} from '../commerce/commerce.repo';
import { buildLocalOrderDelivery, type UnifiedFulfillmentResult } from '../fulfillment/fulfillment.service';
import { readBalanceOrderStock } from '../orders/orders.balance-recovery.repo';
import { hasCompleteUpstreamUnits } from '../upstream/upstream.order.adapter';
import {
  type findClaimedCardsByOrderNoRepo,
  findExistingUpstreamOrderForLocalNoRepo,
} from './payment.fulfill.repo';

export interface ResumeFulfillmentContext {
  product?: ProductRow | null;
  specId?: string;
  contactEmail?: string;
  channel?: 'web' | 'reseller_api';
  selectedCardId?: number;
}

/** 根据历史断点（组合套餐快照、本地库存断点、已扣卡密或上游采购单）恢复半截履约结果，防重入双扣或半套误判 */
export async function tryResumeExistingFulfillment(
  env: Env,
  db: AppDatabase,
  orderNo: string,
  qty: number,
  claimedCardRows: Awaited<ReturnType<typeof findClaimedCardsByOrderNoRepo>>,
  context?: ResumeFulfillmentContext
): Promise<UnifiedFulfillmentResult | null> {
  const isBundle = normalizeBundleItems(context?.product?.bundleItemsJson).length > 0;
  const bundleSnap = await readBundleOrderClaimsRepo(db, orderNo);
  if (bundleSnap?.done && bundleSnap.sealedPayload) {
    const plain = await readDeliveryPayload(env, orderNo, bundleSnap.sealedPayload);
    if (plain) {
      return {
        ok: true,
        deliveredLines: plain.split('\n'),
        orderStatus: 'delivered',
        fulfillmentSource: 'local',
        upstreamSourceId: null,
        upstreamOrderNo: '',
        upstreamCostTotal: 0,
        upstreamStatus: 'none',
        upstreamError: '',
      };
    }
  }
  if (isBundle || bundleSnap) {
    if (bundleSnap || claimedCardRows.length > 0) {
      await rollbackBundleOrderClaimsRepo(db, orderNo);
    }
    return null;
  }

  const localCheckpoint = await readBalanceOrderStock(db, orderNo);
  const channel = context?.channel === 'reseller_api' ? 'reseller_api' : 'web';
  const localOrderStatus =
    channel === 'web' && context?.product?.deliveryType === 'manual' ? 'paid' : 'delivered';

  if (localCheckpoint && localCheckpoint.mode !== 'cards' && context?.product) {
    const lines = buildLocalOrderDelivery(
      {
        channel,
        orderNo,
        productId: context.product.id,
        quantity: qty,
        contactEmail: context.contactEmail || '',
      },
      localCheckpoint.mode,
      Number(localCheckpoint.endSeat || 0)
    );
    return {
      ok: true,
      deliveredLines: lines,
      orderStatus: localOrderStatus,
      fulfillmentSource: 'local',
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none',
      upstreamError: '',
    };
  }

  if (claimedCardRows.length === qty) {
    const claimedCards = await Promise.all(
      claimedCardRows.map(async (card) => {
        const cred = await readStoredCredential(env, card.cardContent, INVENTORY_CREDENTIAL_SCOPE);
        return context?.selectedCardId === card.id && card.publicLabel
          ? `[${card.publicLabel}] ${cred}`
          : cred;
      })
    );
    return {
      ok: true,
      deliveredLines: claimedCards,
      orderStatus: 'delivered',
      fulfillmentSource: 'local',
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none',
      upstreamError: '',
    };
  }

  if (localCheckpoint?.mode === 'cards' && context?.product) {
    const loopCards = await listAvailableLoopCardsForSpecRepo(db, {
      productId: context.product.id,
      productOwnerAgentId: context.product.ownerAgentId,
      specId: context.specId || 'default',
    });
    if (loopCards.length > 0) {
      const selectedLoop = context.selectedCardId
        ? loopCards.find((c) => c.id === context.selectedCardId)
        : undefined;
      const lines: string[] = [];
      if (selectedLoop && qty === 1) {
        const cred = await readStoredCredential(env, selectedLoop.cardContent, INVENTORY_CREDENTIAL_SCOPE);
        lines.push(selectedLoop.publicLabel ? `[${selectedLoop.publicLabel}] ${cred}` : cred);
      } else {
        const startOffset = Math.max(0, Number(localCheckpoint.endSeat || qty) - qty);
        for (let i = 0; i < qty; i++) {
          const lc = loopCards[(startOffset + i) % loopCards.length];
          const cred = await readStoredCredential(env, lc.cardContent, INVENTORY_CREDENTIAL_SCOPE);
          lines.push(cred);
        }
      }
      return {
        ok: true,
        deliveredLines: lines,
        orderStatus: 'delivered',
        fulfillmentSource: 'local',
        upstreamSourceId: null,
        upstreamOrderNo: '',
        upstreamCostTotal: 0,
        upstreamStatus: 'none',
        upstreamError: '',
      };
    }
  }

  const upOrder = await findExistingUpstreamOrderForLocalNoRepo(db, orderNo);
  if (!upOrder) return null;

  if (upOrder.status === 'succeeded') {
    const storedCards = await readStoredCredential(
      env,
      upOrder.cardsJson || '[]',
      `upstream-cards:${upOrder.id}`
    );
    const cards = safeJsonParse<string[]>(storedCards, []);
    if (hasCompleteUpstreamUnits(cards, qty)) {
      return {
        ok: true,
        deliveredLines: cards,
        orderStatus: 'delivered',
        fulfillmentSource: 'upstream',
        upstreamSourceId: upOrder.sourceId,
        upstreamOrderNo: upOrder.upstreamOrderNo || '',
        upstreamCostTotal: Number(upOrder.upstreamCost || 0),
        upstreamStatus: 'delivered',
        upstreamError: '',
      };
    }
  }

  if (['pending', 'timeout_unknown', 'orphan', 'succeeded'].includes(upOrder.status)) {
    return {
      ok: true,
      deliveredLines: [],
      orderStatus: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: upOrder.sourceId,
      upstreamOrderNo: upOrder.upstreamOrderNo || '',
      upstreamCostTotal: Number(upOrder.upstreamCost || 0),
      upstreamStatus: 'pending',
      upstreamError: upOrder.errorMessage || '',
    };
  }

  return {
    ok: false,
    conflictError: upOrder.errorMessage || '上游采购恢复失败',
    deliveredLines: [],
    orderStatus: 'fulfillment_failed',
    fulfillmentSource: 'upstream',
    upstreamSourceId: upOrder.sourceId,
    upstreamOrderNo: upOrder.upstreamOrderNo || '',
    upstreamCostTotal: Number(upOrder.upstreamCost || 0),
    upstreamStatus: 'failed',
    upstreamError: upOrder.errorMessage || '',
  };
}
