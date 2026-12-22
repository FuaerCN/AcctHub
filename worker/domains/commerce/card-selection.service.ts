import type { SelectableCardPublicDto } from '@shared/contracts/extensions.contract';
import { roundCurrency } from '@shared/domain/money';
import type { SQL } from 'drizzle-orm';
import type { ProductRow } from '../../db/schema/index';
import type { Env, TenantContext } from '../../env';
import { INVENTORY_CREDENTIAL_SCOPE, readStoredCredential } from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { claimSingleCardAtomic, incrementProductSalesCount } from '../fulfillment/fulfillment.repo';
import { findActiveProductByIdOrSlug } from '../storefront/storefront.repo';
import {
  countActivePendingSelectableLocksForActorRepo,
  findAvailableSelectableCardForFulfillRepo,
  findSelectableCardByIdRepo,
  isSelectableCardLockedByOtherOrderRepo,
  listPublicSelectableCardsRepo,
} from './commerce.repo';

const MAX_PENDING_SELECTABLE_LOCKS_PER_ACTOR = 3;

/** 前台查询支持卡密预选商品的公开标签列表（严禁返回 card_content 密文/明文，自动隐藏已被在途订单软锁的靓号） */
export async function listSelectableCardsPublic(
  env: Env,
  tenant: TenantContext,
  idOrSlug: string,
  specId = ''
): Promise<{ allow_card_selection: boolean; default_select_fee: number; cards: SelectableCardPublicDto[] }> {
  const db = createDb(env.DB);
  const ownerAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
  const includePrivate = Boolean(ownerAgentId > 0 && tenant.capabilities?.allow_private_products);
  const prod = await findActiveProductByIdOrSlug(db, idOrSlug, ownerAgentId, includePrivate);
  if (!prod || Number(prod.allowCardSelection || 0) !== 1) {
    return { allow_card_selection: false, default_select_fee: 0, cards: [] };
  }

  const rows = await listPublicSelectableCardsRepo(db, prod.id, prod.ownerAgentId, specId);

  const defaultFee = Math.max(0, roundCurrency(Number(prod.cardSelectFee || 0)));
  return {
    allow_card_selection: true,
    default_select_fee: defaultFee,
    cards: rows.map((r) => ({
      id: r.id,
      public_label: r.publicLabel,
      select_fee: Number(r.selectFee) > 0 ? roundCurrency(Number(r.selectFee)) : defaultFee,
    })),
  };
}

/** 下单前校验用户预选的卡密是否合法可用（含公开标签、并发在途软锁与防恶意囤号上限），并返回选号加价金额 */
export async function validateSelectedCardForCheckout(
  db: AppDatabase,
  params: {
    product: ProductRow;
    specId: string;
    qty: number;
    selectedCardId?: number;
    userId?: number | null;
    email?: string;
    buyerIp?: string;
    excludeOrderNo?: string;
  }
): Promise<{ selectedCardId: number | null; selectFee: number; publicLabel: string }> {
  if (!params.selectedCardId) {
    return { selectedCardId: null, selectFee: 0, publicLabel: '' };
  }
  if (Number(params.product.allowCardSelection || 0) !== 1) {
    throw Errors.validation('该商品未开启卡密预选功能');
  }
  if (params.qty !== 1) {
    throw Errors.validation('指定预选卡密每次仅支持购买 1 件');
  }
  const card = await findSelectableCardByIdRepo(db, params.selectedCardId);

  if (
    !card ||
    card.productId !== params.product.id ||
    card.ownerAgentId !== params.product.ownerAgentId ||
    card.specId !== params.specId ||
    card.status !== 'available' ||
    !card.publicLabel.trim()
  ) {
    throw Errors.conflict('您预选的卡密刚刚已被其他买家拍下或已失效，请重新挑选');
  }

  if (Number(card.isLoop || 0) !== 1) {
    const locked = await isSelectableCardLockedByOtherOrderRepo(db, card.id, params.excludeOrderNo);
    if (locked) {
      throw Errors.conflict('您预选的卡密正被其他买家锁定支付中，请稍候或重新挑选其他号码');
    }
    const actorLocks = await countActivePendingSelectableLocksForActorRepo(db, {
      userId: params.userId,
      email: params.email,
      buyerIp: params.buyerIp,
    });
    if (actorLocks >= MAX_PENDING_SELECTABLE_LOCKS_PER_ACTOR) {
      throw Errors.conflict(
        `您当前已有 ${actorLocks} 笔未支付的预选卡密订单，请先完成或取消待付订单后再选新号`
      );
    }
  }

  const defaultFee = Math.max(0, roundCurrency(Number(params.product.cardSelectFee || 0)));
  const fee = Number(card.selectFee) > 0 ? roundCurrency(Number(card.selectFee)) : defaultFee;
  return {
    selectedCardId: card.id,
    selectFee: fee,
    publicLabel: card.publicLabel,
  };
}

/** CAS 原子锁定并交付买家预选的特定卡密（含二次归属/规格/预选开关/软锁校验与循环卡密恢复断点） */
export async function fulfillSelectedCardAtomically(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    productId: number;
    productOwnerAgentId: number;
    specId: string;
    selectedCardId: number;
    guard?: SQL;
    alreadyClaimed?: boolean;
    postLocalStock?: (mode: 'cards' | 'seats' | 'manual') => Promise<number | null>;
  }
) {
  const card = await findAvailableSelectableCardForFulfillRepo(db, {
    cardId: params.selectedCardId,
    productId: params.productId,
    productOwnerAgentId: params.productOwnerAgentId,
    specId: params.specId,
    orderNo: params.orderNo,
  });

  if (!card) {
    return {
      ok: false as const,
      conflictError: '您预选的卡密刚刚已被其他买家抢先拍下或归属已失效，已自动取消扣款',
      deliveredLines: [] as string[],
      orderStatus: 'fulfillment_failed' as const,
      fulfillmentSource: 'local' as const,
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none' as const,
      upstreamError: 'selected card unavailable',
    };
  }

  const cred = await readStoredCredential(env, card.cardContent, INVENTORY_CREDENTIAL_SCOPE);
  if (Number(card.isLoop || 0) !== 1) {
    const claimed = await claimSingleCardAtomic(db, card.id, params.orderNo, params.guard);
    if (!claimed) {
      return {
        ok: false as const,
        conflictError: '您预选的卡密刚刚已被其他买家抢先拍下，已自动取消扣款',
        deliveredLines: [] as string[],
        orderStatus: 'fulfillment_failed' as const,
        fulfillmentSource: 'local' as const,
        upstreamSourceId: null,
        upstreamOrderNo: '',
        upstreamCostTotal: 0,
        upstreamStatus: 'none' as const,
        upstreamError: 'selected card race lost',
      };
    }
  }

  // 循环卡密与普通预选卡密在有恢复检查点能力时统一写入断点，防止崩溃重入重复累加或误退单
  if (params.postLocalStock && !params.alreadyClaimed) {
    if ((await params.postLocalStock('cards')) === null) {
      throw new Error('预选卡密库存入账未完成');
    }
  } else if (!params.alreadyClaimed) {
    await incrementProductSalesCount(db, params.productId, 1, params.guard);
  }
  return {
    ok: true as const,
    deliveredLines: [card.publicLabel ? `[${card.publicLabel}] ${cred}` : cred],
    orderStatus: 'delivered' as const,
    fulfillmentSource: 'local' as const,
    upstreamSourceId: null,
    upstreamOrderNo: '',
    upstreamCostTotal: 0,
    upstreamStatus: 'none' as const,
    upstreamError: '',
  };
}
