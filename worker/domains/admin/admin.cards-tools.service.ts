import type { Env } from '../../env';
import { INVENTORY_CREDENTIAL_SCOPE, readStoredCredential } from '../../infra/credential-storage';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import {
  findMainProductForCardExportRepo,
  listAvailableCardsByProductRepo,
  listOrdersContactByOrderNosRepo,
  listProductTitlesByIdsRepo,
  listRecentCardsForLookupRepo,
} from './admin.cards-tools.repo';

const LOOKUP_DECRYPT_BATCH_SIZE = 25;

/** 按卡密明文片段反查归属商品与订单（售后防骗核心工具，分批并发解密 + 按需查标题） */
export async function lookupAdminCardsByContent(env: Env, query: string) {
  const needle = query.trim().toLowerCase();
  if (needle.length < 3) throw Errors.validation('请至少输入 3 个字符进行卡密反查');
  const db = createDb(env.DB);
  const cardRows = await listRecentCardsForLookupRepo(db, 1000);

  const rawMatches: Array<{
    card_id: number;
    product_id: number;
    spec_id: string;
    status: string;
    is_loop: number;
    order_no: string | null;
    sold_at: string | null;
    card_content: string;
  }> = [];
  const matchedProductIds: number[] = [];
  const matchedOrderNos = new Set<string>();

  for (let i = 0; i < cardRows.length && rawMatches.length < 30; i += LOOKUP_DECRYPT_BATCH_SIZE) {
    const batch = cardRows.slice(i, i + LOOKUP_DECRYPT_BATCH_SIZE);
    const decrypted = await Promise.all(
      batch.map((row) => readStoredCredential(env, row.cardContent, INVENTORY_CREDENTIAL_SCOPE))
    );
    for (let j = 0; j < batch.length; j++) {
      const row = batch[j];
      const plain = decrypted[j] ?? '';
      if (!plain.toLowerCase().includes(needle)) continue;
      if (row.orderNo) matchedOrderNos.add(row.orderNo);
      matchedProductIds.push(row.productId);
      rawMatches.push({
        card_id: row.id,
        product_id: row.productId,
        spec_id: row.specId,
        status: row.status,
        is_loop: Number(row.isLoop || 0),
        order_no: row.orderNo,
        sold_at: row.soldAt,
        card_content: plain,
      });
      if (rawMatches.length >= 30) break;
    }
  }

  const [prodMap, orderRows] = await Promise.all([
    listProductTitlesByIdsRepo(db, matchedProductIds),
    listOrdersContactByOrderNosRepo(db, [...matchedOrderNos]),
  ]);
  const orderMap = new Map(orderRows.map((o) => [o.orderNo, o]));

  const matches = rawMatches.map((m) => {
    const orderInfo = m.order_no ? orderMap.get(m.order_no) : undefined;
    return {
      ...m,
      product_title: prodMap.get(m.product_id) || `#${m.product_id}`,
      ...(orderInfo
        ? {
            contact_email: orderInfo.contactEmail,
            buyer_ip: orderInfo.buyerIp || '',
            order_status: orderInfo.status,
          }
        : {}),
    };
  });

  return { matches };
}

/** 一键导出商品未售可用卡密纯文本 TXT */
export async function exportAvailableProductCardsTxt(env: Env, productId: number, specId?: string) {
  const db = createDb(env.DB);
  const owned = await findMainProductForCardExportRepo(db, productId);
  if (!owned) {
    throw Errors.notFound('主站商品不存在或属于分站私有商品，无法在主站导出卡密');
  }
  const rows = await listAvailableCardsByProductRepo(db, productId, specId, 5000);
  const lines = await Promise.all(
    rows.map((r) => readStoredCredential(env, r.cardContent, INVENTORY_CREDENTIAL_SCOPE))
  );
  return {
    filename: `product-${productId}${specId ? `-${specId}` : ''}-available-cards.txt`,
    content: lines.join('\n'),
    count: lines.length,
  };
}
