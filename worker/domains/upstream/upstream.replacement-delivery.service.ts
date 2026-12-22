import type { OrderRow, UpstreamOrderDbRow } from '../../db/schema/index';
import { type Env, isDevOrTestEnv } from '../../env';
import {
  getCloudflareSaasConfig,
  isDomainExpiryPassed,
  normalizeHostname,
} from '../../infra/cloudflare-saas';
import {
  containsBuiltInSampleCredential,
  readDeliveryPayload,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../infra/credential-storage';
import { encryptSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { dispatchOrderDeliveryEmail } from '../../infra/mail';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { findOrderByNo } from '../payment/payment.order.repo';
import { findPrimaryActiveHostname, findTenantDomainByHost } from '../tenant/tenant.repo';
import { hasCompleteUpstreamUnits } from './upstream.order.adapter';
import { findConflictingUpstreamOrderNoRepo, findUpstreamOrderByIdRepo } from './upstream.orders.repo';
import {
  findAgentSlugByIdRepo,
  findSupportTicketByIdRepo,
  resolveOrderBrandNameRepo,
} from './upstream.recovery.repo';
import {
  abortLocalReplacementAndReleaseCardsRepo,
  completeReplacementRepo,
  findLatestSucceededReplacementByTicketRepo,
  findReplacementByTicketIdRepo,
  hasActiveOrderRefundRepo,
  hasPaidOrderPaymentIntentRepo,
  orphanReplacementRepo,
  rememberReplacementMailStatusRepo,
  retryReplacementMailRepo,
  savePendingReplacementCardsRepo,
} from './upstream.replacement.repo';
import { findUpstreamSourceById } from './upstream.repo';

export type ReplacementPurchaseRow = UpstreamOrderDbRow;
export type ReplacementSupportTicket = NonNullable<Awaited<ReturnType<typeof findSupportTicketByIdRepo>>>;

const REPLACEMENT_DELIVERY_CAS_RETRIES = 8;

/** 判断换新卡密批次是否具备交付或同批重复卡密立即隔离（orphan）条件（同步/回调/轮询共享单一真相源） */
export function hasReplacementCardsForDeliveryOrQuarantine(
  cards: string[],
  quantity: number,
  sourceId: number
): boolean {
  if (hasCompleteUpstreamUnits(cards, quantity)) return true;
  if (sourceId === 0) return false;
  const trimmed = cards.map((c) => c.trim()).filter(Boolean);
  return trimmed.length === quantity && new Set(trimmed).size < quantity;
}

export function isOriginalDelivery(
  order: OrderRow | null,
  ticket: ReplacementSupportTicket
): order is OrderRow {
  return (
    !!order &&
    order.status === 'delivered' &&
    !!order.deliveredPayload?.trim() &&
    Number(order.totalAmount || 0) + Number(order.promoUsedAmount || 0) > 0 &&
    ticket.orderNo === order.orderNo &&
    ticket.userId === order.userId &&
    ticket.siteAgentId === (order.agentId ?? 0) &&
    (order.userId !== null || ticket.contactEmail.toLowerCase() === order.contactEmail.toLowerCase())
  );
}

export async function hasConfirmedPayment(
  db: ReturnType<typeof createDb>,
  order: OrderRow
): Promise<boolean> {
  if (order.paymentMethod === 'balance') return true;
  return hasPaidOrderPaymentIntentRepo(db, order.orderNo, order.id);
}

export async function getReplacement(env: Env, ticketId: number) {
  return findReplacementByTicketIdRepo(createDb(env.DB), ticketId);
}

export async function decryptReplacementCards(env: Env, row: ReplacementPurchaseRow): Promise<string[]> {
  if (!row.cardsJson || row.cardsJson === '[]') return [];
  const raw = await readStoredCredential(env, row.cardsJson, `upstream-cards:${row.id}`).catch(() => '[]');
  const parsed = safeJsonParse<string[]>(raw, []);
  return Array.isArray(parsed) ? parsed.filter((c) => typeof c === 'string' && Boolean(c.trim())) : [];
}

async function getLatestSucceededReplacement(env: Env, ticketId: number) {
  const db = createDb(env.DB);
  const direct = await findReplacementByTicketIdRepo(db, ticketId);
  if (direct?.status === 'succeeded') return direct;
  const ticket = await findSupportTicketByIdRepo(db, ticketId);
  if (!ticket?.orderNo) return null;
  return findLatestSucceededReplacementByTicketRepo(db, ticketId, ticket.orderNo);
}

export async function getCompletedReplacementMailStatus(env: Env, ticketId: number) {
  const purchase = await getLatestSucceededReplacement(env, ticketId);
  return purchase ? purchase.replacementMailStatus : null;
}

export function toReplacementReceipt(row: ReplacementPurchaseRow, cards: string[] = []) {
  const status = row.status === 'succeeded' ? 'delivered' : row.status;
  return {
    ok: true as const,
    status,
    cards,
    upstreamOrderNo: row.upstreamOrderNo,
    upstreamSourceName: row.sourceName,
    cost: row.upstreamCost,
    mailStatus: row.replacementMailStatus || 'not_requested',
    errorMessage: row.errorMessage,
  };
}

function appendReplacementBlock(previousDelivery: string, cards: string[]): string {
  const blockBody = cards
    .map((c) => c.trim())
    .filter(Boolean)
    .join('\n');
  const block = `--- 售后换新补发 ---\n${blockBody}`;
  if (
    previousDelivery === block ||
    previousDelivery.endsWith(`\n\n${block}`) ||
    previousDelivery.includes(`\n\n${block}\n\n`)
  ) {
    return previousDelivery;
  }
  return `${previousDelivery}\n\n${block}`;
}

export async function deliverReplacementPurchase(
  env: Env,
  row: ReplacementPurchaseRow,
  cards: string[],
  upstreamOrderNo: string,
  actualCost: number,
  originUrl: string
): Promise<'succeeded' | 'orphan' | 'pending'> {
  if (row.status === 'succeeded') return 'succeeded';
  if (row.status === 'orphan' || row.status === 'failed' || row.status === 'refunded') return 'orphan';
  const trimmedInputCards = cards.map((c) => c.trim()).filter(Boolean);
  const hasIntraBatchDuplicate =
    trimmedInputCards.length === row.quantity && new Set(trimmedInputCards).size < row.quantity;
  if (!hasCompleteUpstreamUnits(cards, row.quantity) && !hasIntraBatchDuplicate) return 'pending';
  const cardsJson = await encryptSecret(env, JSON.stringify(cards), `upstream-cards:${row.id}`);
  const db = createDb(env.DB);
  const reply = row.replacementNote || '您好，换新已完成。请使用原订单的查单方式查看新凭证。';

  for (let attempt = 0; attempt < REPLACEMENT_DELIVERY_CAS_RETRIES; attempt++) {
    const ticket = row.replacementTicketId
      ? await findSupportTicketByIdRepo(db, row.replacementTicketId)
      : null;
    const order = row.replacementOrderNo ? await findOrderByNo(db, row.replacementOrderNo) : null;
    if (
      !ticket ||
      !isOriginalDelivery(order, ticket) ||
      Number(order.productOwnerAgentId || 0) !== 0 ||
      ticket.category !== 'after_sale' ||
      ticket.status === 'closed' ||
      (await hasActiveOrderRefundRepo(db, order.orderNo)) ||
      !(await hasConfirmedPayment(db, order))
    ) {
      if (row.sourceId === 0) {
        await abortLocalReplacementAndReleaseCardsRepo(
          db,
          row,
          '原订单退款或工单已关闭，本地兜底换新已中止回库'
        );
        return 'orphan';
      }
      await orphanReplacementRepo(db, row.id, { upstreamOrderNo, upstreamCost: actualCost, cardsJson });
      return 'orphan';
    }

    const previousPlain = await readDeliveryPayload(env, order.orderNo, order.deliveredPayload);
    const existingLines = new Set(
      previousPlain
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && s !== '--- 售后换新补发 ---')
    );
    const trimmedCards = cards.map((c) => c.trim());
    const cardLines = trimmedCards.flatMap((c) =>
      c
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    );
    const hasIntraBatchDup =
      new Set(trimmedCards).size !== trimmedCards.length || new Set(cardLines).size !== cardLines.length;
    const hasOverlapWithDelivered =
      trimmedCards.some((c) => existingLines.has(c)) || cardLines.some((line) => existingLines.has(line));
    if (row.sourceId === 0) {
      if (
        cards.some((c) => containsBuiltInSampleCredential(c)) ||
        hasIntraBatchDup ||
        hasOverlapWithDelivered
      ) {
        await abortLocalReplacementAndReleaseCardsRepo(
          db,
          row,
          '本地兜底换新检测到重复凭证或样例卡密，已中止交付并安全回库'
        );
        return 'orphan';
      }
    } else {
      const source = await findUpstreamSourceById(db, row.sourceId);
      const isMockSource = source?.adapter_type === 'mock_sandbox';
      const normalizedUpstreamOrderNo = upstreamOrderNo.trim();
      if (!isMockSource && normalizedUpstreamOrderNo) {
        const conflictRow = await findConflictingUpstreamOrderNoRepo(
          db,
          row.sourceId,
          normalizedUpstreamOrderNo,
          row.id
        );
        if (conflictRow) {
          const conflictMsg = `上游换新返回单号（${normalizedUpstreamOrderNo}）已被同源其他采购记录占用，已拦截交付并封存至 orphan 待人工核查`;
          await orphanReplacementRepo(db, row.id, {
            upstreamOrderNo: '',
            upstreamCost: actualCost,
            cardsJson,
            errorMessage: conflictMsg,
          });
          void dispatchOpsNotification(env, 'upstream_alert', '【售后换新单号冲突拦截】已封存至 orphan', [
            `工单 #${ticket.ticketNo} / 原订单 ${order.orderNo}`,
            `上游采购单 #${row.id}（冲突上游单号 ${normalizedUpstreamOrderNo}）`,
            conflictMsg,
          ]);
          return 'orphan';
        }
      }
      if (!isMockSource && cards.some((c) => containsBuiltInSampleCredential(c))) {
        const sampleMsg = '真实上游渠道返回内置演示样例卡密，已拦截换新交付并封存至 orphan 记录';
        await orphanReplacementRepo(db, row.id, {
          upstreamOrderNo: normalizedUpstreamOrderNo,
          upstreamCost: actualCost,
          cardsJson,
          errorMessage: sampleMsg,
        });
        void dispatchOpsNotification(env, 'upstream_alert', '【售后换新样例拦截告警】真实上游返回演示卡密', [
          `工单 #${ticket.ticketNo} / 原订单 ${order.orderNo}`,
          `上游采购单 #${row.id}（${normalizedUpstreamOrderNo || row.idempotencyOutTradeNo}）`,
          sampleMsg,
        ]);
        return 'orphan';
      }
      if (hasIntraBatchDup || hasOverlapWithDelivered) {
        const dupMsg = hasIntraBatchDup
          ? '上游换新同批次返回重复卡密，已拦截交付并封存至 orphan 待人工核查'
          : '上游换新返回与原订单已交付凭证重复的卡密，已拦截交付并封存至 orphan 待人工核查';
        await orphanReplacementRepo(db, row.id, {
          upstreamOrderNo,
          upstreamCost: actualCost,
          cardsJson,
          errorMessage: dupMsg,
        });
        void dispatchOpsNotification(env, 'upstream_alert', '【售后换新重复卡密拦截】已封存至 orphan', [
          `工单 #${ticket.ticketNo} / 原订单 ${order.orderNo}`,
          `上游采购单 #${row.id}（${upstreamOrderNo || row.idempotencyOutTradeNo}）`,
          dupMsg,
        ]);
        return 'orphan';
      }
    }
    const newDelivery = await sealDeliveryPayload(
      env,
      order.orderNo,
      appendReplacementBlock(previousPlain, cards)
    );
    const completed = await completeReplacementRepo(db, {
      purchaseId: row.id,
      orderNo: order.orderNo,
      ticketId: ticket.id,
      previousDelivery: order.deliveredPayload,
      newDelivery,
      cardsJson,
      upstreamOrderNo,
      actualCost,
      reply,
    });
    if (completed) {
      bumpEdgeCacheVersion({ scope: 'catalog' });
      await sendReplacementMail(env, ticket.id, originUrl).catch(() => undefined);
      return 'succeeded';
    }

    const current = await findUpstreamOrderByIdRepo(db, row.id);
    if (!current || current.status === 'failed' || current.status === 'refunded') {
      return 'orphan';
    }
    if (current.status === 'succeeded' || current.status === 'orphan') {
      return current.status;
    }
  }

  if (row.sourceId === 0) {
    await abortLocalReplacementAndReleaseCardsRepo(db, row, '并发交付竞争超时，本地兜底换新卡密已安全回库');
    return 'orphan';
  }
  await savePendingReplacementCardsRepo(db, row.id, {
    upstreamOrderNo,
    upstreamCost: actualCost,
    cardsJson,
  });
  return 'pending';
}

export async function sendReplacementMail(env: Env, ticketId: number, originUrl: string, retry = false) {
  const db = createDb(env.DB);
  const row = await getLatestSucceededReplacement(env, ticketId);
  if (row?.status !== 'succeeded' || !row.replacementOrderNo) throw Errors.conflict('换新尚未交付');
  if (row.replacementMailStatus === 'sent') return { mailStatus: 'sent' };
  const order = await findOrderByNo(db, row.replacementOrderNo);
  if (order?.status !== 'delivered') throw Errors.conflict('原订单当前无法补发邮件');
  if (await hasActiveOrderRefundRepo(db, order.orderNo)) {
    throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止补发换新邮件');
  }
  if (!order.publicOrderNo) {
    await rememberReplacementMailStatusRepo(db, row.id, 'disabled');
    return { mailStatus: 'disabled' };
  }
  const ownerAgentId = order.agentId ?? 0;
  const cards = await decryptReplacementCards(env, row);
  if (cards.length === 0) {
    throw Errors.conflict('换新凭证内容不可用，无法发送换新邮件');
  }
  if (retry) {
    await retryReplacementMailRepo(db, ownerAgentId, `order_replacement:${order.publicOrderNo}:${row.id}`);
  }
  const isProd = !isDevOrTestEnv(env);
  const parseSafeLookup = (raw: string): URL | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        parsed.username ||
        parsed.password
      ) {
        return null;
      }
      const host = normalizeHostname(parsed.hostname);
      if (!host) return null;
      const isLoopback =
        host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
      if (isProd && (parsed.protocol !== 'https:' || Boolean(parsed.port) || isLoopback)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  };
  const persistedParsed = parseSafeLookup(order.lookupUrl || '');
  let lookupUrl: string | undefined = persistedParsed ? persistedParsed.toString() : undefined;
  if (ownerAgentId > 0) {
    const [primaryHost, saasCfg, liveSlug] = await Promise.all([
      findPrimaryActiveHostname(db, ownerAgentId),
      getCloudflareSaasConfig(env),
      findAgentSlugByIdRepo(db, ownerAgentId),
    ]);
    const agentSlug = (liveSlug || order.tenantSlug || '').trim().toLowerCase();
    const isActiveOwnedDomainHit = (hit: Awaited<ReturnType<typeof findTenantDomainByHost>>) =>
      Boolean(hit) &&
      hit?.agent?.id === ownerAgentId &&
      hit.status === 'active' &&
      !isDomainExpiryPassed(hit.expiresAt);
    if (persistedParsed) {
      const parsedHost = normalizeHostname(persistedParsed.hostname);
      const isReservedCnameTarget = Boolean(saasCfg.cnameTarget) && parsedHost === saasCfg.cnameTarget;
      const domainHit = isReservedCnameTarget ? null : await findTenantDomainByHost(db, parsedHost);
      const validCustom = isActiveOwnedDomainHit(domainHit);
      const validNeutral =
        !isReservedCnameTarget &&
        !domainHit &&
        Boolean(saasCfg.neutralBaseDomain && agentSlug) &&
        parsedHost === `${agentSlug}.${saasCfg.neutralBaseDomain}`;
      const validLocal =
        !isReservedCnameTarget &&
        !domainHit &&
        !isProd &&
        Boolean(agentSlug) &&
        parsedHost === `${agentSlug}.localhost`;
      if (!validCustom && !validNeutral && !validLocal) {
        lookupUrl = undefined;
      }
    }
    if (!lookupUrl) {
      if (primaryHost) {
        lookupUrl = `https://${primaryHost}/orders`;
      } else if (saasCfg.neutralBaseDomain && agentSlug) {
        const neutralHost = normalizeHostname(`${agentSlug}.${saasCfg.neutralBaseDomain}`);
        if (neutralHost && neutralHost !== saasCfg.cnameTarget) {
          const neutralHit = await findTenantDomainByHost(db, neutralHost);
          if (!neutralHit || isActiveOwnedDomainHit(neutralHit)) {
            lookupUrl = `https://${neutralHost}/orders`;
          }
        }
      }
    }
  } else if (!lookupUrl) {
    const fallbackOrigin = parseSafeLookup(originUrl.trim().replace(/\/$/, ''));
    if (fallbackOrigin) {
      lookupUrl = `${fallbackOrigin.origin}/orders`;
    }
  }
  const result = await dispatchOrderDeliveryEmail(env, {
    ownerAgentId,
    brandName: await resolveOrderBrandNameRepo(db, ownerAgentId),
    toEmail: order.contactEmail,
    orderNo: order.publicOrderNo || '',
    productTitle: order.productTitle,
    specName: order.specName,
    quantity: row.quantity,
    totalAmount: 0,
    deliveredPayload: cards.join('\n'),
    lookupUrl,
    scene: 'order_replacement',
    eventKey: String(row.id),
  }).catch(() => ({ mail_status: 'failed' }));
  await rememberReplacementMailStatusRepo(db, row.id, result.mail_status);
  return { mailStatus: result.mail_status };
}
