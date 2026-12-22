import type { Env } from '../../env';
import {
  containsBuiltInSampleCredential,
  outboundWebhookSecretScope,
  readScopedVaultCredential,
  sealDeliveryPayload,
} from '../../infra/credential-storage';
import { sha256Hex, timingSafeEqual } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { dispatchOrderDeliveryEmail } from '../../infra/mail';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { resolveSiteBrandName } from '../payment/payment.order.repo';
import { settleDeferredDeliveredOrderProfits } from '../upstream/upstream.deferred-profit.service';
import {
  applyWebhookOrderFulfillCasRepo,
  claimInboundWebhookReplayRepo,
  findOrderForWebhookFulfillRepo,
  hasActiveOrderRefundRepo,
  listEnabledOutboundWebhooksRepo,
  releaseInboundWebhookReplayRepo,
} from './webhooks.repo';

// 入站异步回调仅允许对尚未交付的订单执行回填交付
const WEBHOOK_INBOUND_CALLBACK_STATUSES = ['paid', 'upstream_pending', 'fulfillment_failed'];
const MAX_WEBHOOK_FULFILL_PAYLOAD_LEN = 20_000;
const UNIX_SECONDS_RE = /^\d{9,12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const WEBHOOK_REPLAY_WINDOW_SEC = 300;
const MAX_INBOUND_REPLAY_ENTRIES = 2048;
const usedInboundWebhookReplays = new Map<string, number>();

function claimInboundWebhookReplaySlot(replayKey: string, nowSec: number): boolean {
  if (usedInboundWebhookReplays.size >= MAX_INBOUND_REPLAY_ENTRIES) {
    for (const [k, exp] of usedInboundWebhookReplays.entries()) {
      if (exp <= nowSec) usedInboundWebhookReplays.delete(k);
    }
    while (usedInboundWebhookReplays.size >= MAX_INBOUND_REPLAY_ENTRIES) {
      const oldestKey = usedInboundWebhookReplays.keys().next().value;
      if (oldestKey === undefined) break;
      usedInboundWebhookReplays.delete(oldestKey);
    }
  }
  const existingExp = usedInboundWebhookReplays.get(replayKey);
  if (existingExp !== undefined && existingExp > nowSec) {
    return false;
  }
  usedInboundWebhookReplays.set(replayKey, nowSec + WEBHOOK_REPLAY_WINDOW_SEC + 30);
  return true;
}

function releaseInboundWebhookReplaySlot(replayKey: string): void {
  usedInboundWebhookReplays.delete(replayKey);
}

export function resetInboundWebhookReplayCacheForTest(): void {
  usedInboundWebhookReplays.clear();
}

/** 计算业务出站/入站 Webhook HMAC-SHA256 签名（hex） */
export async function computeWebhookHmacHex(
  secret: string,
  timestamp: string,
  bodyText: string
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${bodyText}`));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 外部系统异步开通完成后，凭 Webhook HMAC 签名主动回调回填订单交付凭证（带在途退款互斥锁与延迟分润收口） */
export async function handleExternalFulfillCallback(
  env: Env,
  req: Request,
  bodyText: string,
  parsed: { order_no: string; delivered_payload: string }
) {
  const db = createDb(env.DB);
  const sigHeader = (req.headers.get('X-AcctHub-Signature') || '').replace(/^sha256=/i, '').trim();
  const tsHeader = (req.headers.get('X-AcctHub-Timestamp') || '').trim();
  if (!sigHeader || !tsHeader) {
    throw Errors.unauthorized('缺少 Webhook 签名头（X-AcctHub-Signature / X-AcctHub-Timestamp）');
  }
  if (!UNIX_SECONDS_RE.test(tsHeader)) {
    throw Errors.unauthorized('Webhook 签名时间戳格式非法');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const tsNum = Number(tsHeader);
  if (!Number.isSafeInteger(tsNum) || Math.abs(nowSec - tsNum) > WEBHOOK_REPLAY_WINDOW_SEC) {
    throw Errors.unauthorized('Webhook 签名时间戳已过期');
  }
  if (!SHA256_HEX_RE.test(sigHeader)) {
    throw Errors.unauthorized('Webhook 签名格式无效');
  }

  const trimmedPayload = (parsed.delivered_payload || '').trim();
  if (!trimmedPayload || trimmedPayload.length > MAX_WEBHOOK_FULFILL_PAYLOAD_LEN) {
    throw Errors.validation('Webhook 回填凭证内容为空或超过最大长度限制');
  }
  if (containsBuiltInSampleCredential(trimmedPayload)) {
    throw Errors.validation('Webhook 回填凭证包含内置演示样本卡密，已拒绝');
  }

  const hooks = await listEnabledOutboundWebhooksRepo(db, 0);
  let verifiedHookId = 0;
  const normalizedSig = sigHeader.toLowerCase();
  for (const h of hooks) {
    if (Number(h.allowFulfillOverride || 0) !== 1 || !h.secretEnc) continue;
    const secret = await readScopedVaultCredential(
      env,
      h.secretEnc,
      outboundWebhookSecretScope(Number(h.ownerAgentId || 0))
    ).catch(() => '');
    if (!secret) continue;
    const expected = await computeWebhookHmacHex(secret, tsHeader, bodyText);
    if (timingSafeEqual(expected.toLowerCase(), normalizedSig)) {
      verifiedHookId = h.id;
      break;
    }
  }
  if (verifiedHookId === 0) {
    throw Errors.unauthorized('Webhook 回填签名验证失败或未授权自动回填');
  }

  const deliveryIdHeader = (req.headers.get('X-AcctHub-Delivery-Id') || '').trim().slice(0, 128);
  const replayKey = deliveryIdHeader
    ? `wh-id:${verifiedHookId}:${deliveryIdHeader}`
    : `wh-sig:${verifiedHookId}:${await sha256Hex(`${tsHeader}.${normalizedSig}`)}`;
  const replayExpiresAtSec = nowSec + WEBHOOK_REPLAY_WINDOW_SEC + 30;
  if (!claimInboundWebhookReplaySlot(replayKey, nowSec)) {
    throw Errors.conflict('检测到重复的 Webhook 回调重放请求');
  }
  let claimedDurable = false;
  try {
    claimedDurable = await claimInboundWebhookReplayRepo(db, replayKey, nowSec, replayExpiresAtSec);
  } catch (err) {
    releaseInboundWebhookReplaySlot(replayKey);
    throw err;
  }
  if (!claimedDurable) {
    throw Errors.conflict('检测到重复的 Webhook 回调重放请求');
  }

  const releaseReplay = async () => {
    releaseInboundWebhookReplaySlot(replayKey);
    await releaseInboundWebhookReplayRepo(db, replayKey).catch(() => undefined);
  };

  let keepReplayLock = false;
  let found: Awaited<ReturnType<typeof findOrderForWebhookFulfillRepo>>;
  try {
    found = await findOrderForWebhookFulfillRepo(db, parsed.order_no);
    if (!found) {
      throw Errors.notFound('订单不存在');
    }
    const { order } = found;
    if (Number(order.productOwnerAgentId || 0) !== 0) {
      throw Errors.forbidden('分站私有商品订单不支持通过主站外部 Webhook 回调覆写');
    }
    if (!WEBHOOK_INBOUND_CALLBACK_STATUSES.includes(order.status)) {
      if (order.status === 'delivered') keepReplayLock = true;
      throw Errors.conflict(`订单当前状态为 ${order.status}，不允许外部回调覆写交付`);
    }
    const requiredQty = Math.max(1, Number(order.quantity || 1));
    if (requiredQty > 1 && (found.prodDeliveryType || 'auto') !== 'manual') {
      const lines = trimmedPayload
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length < requiredQty || new Set(lines).size < requiredQty) {
        throw Errors.validation(
          `Webhook 回填凭证数量或唯一性不足订单购买件数（需至少 ${requiredQty} 条不同凭证）`
        );
      }
    }
    if (await hasActiveOrderRefundRepo(db, order.orderNo)) {
      throw Errors.conflict('订单已进入退款流程，禁止外部回调覆写交付');
    }

    const sealed = await sealDeliveryPayload(env, order.orderNo, trimmedPayload);
    const updated = await applyWebhookOrderFulfillCasRepo(
      db,
      order.orderNo,
      WEBHOOK_INBOUND_CALLBACK_STATUSES,
      sealed,
      { countUpstreamSale: true }
    );
    if (!updated) {
      const latest = await findOrderForWebhookFulfillRepo(db, order.orderNo).catch(() => null);
      if (latest?.order.status === 'delivered') keepReplayLock = true;
      throw Errors.conflict('订单状态已变更或存在在途退款，无法重复回调回填');
    }
    keepReplayLock = true;
  } finally {
    if (!keepReplayLock) {
      await releaseReplay();
    }
  }
  const { order } = found;

  await settleDeferredDeliveredOrderProfits(env, db, found);
  if ((order.channel || 'web') !== 'reseller_api') {
    await settleAffiliateRewardForOrder(env, order.orderNo).catch(() => undefined);
  }
  bumpEdgeCacheVersion({ scope: 'catalog' });

  const ownerAgentId = Number(order.agentId || 0);
  const brandName = await resolveSiteBrandName(db, ownerAgentId);
  await dispatchOrderDeliveryEmail(env, {
    ownerAgentId,
    brandName,
    toEmail: order.contactEmail,
    orderNo: order.publicOrderNo || order.orderNo,
    productTitle: order.productTitle,
    specName: order.specName,
    quantity: Math.max(1, Number(order.quantity || 1)),
    totalAmount: order.totalAmount,
    deliveredPayload: trimmedPayload,
    warrantySummary: order.warrantySummary || undefined,
    lookupUrl: order.lookupUrl || undefined,
    scene: 'order_delivery',
  }).catch(() => undefined);

  return { ok: true, order_no: order.orderNo, status: 'delivered' };
}
