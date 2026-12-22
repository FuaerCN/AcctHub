import type { BusinessWebhookEvent, OutboundWebhookDto } from '@shared/contracts/extensions.contract';
import type { OutboundWebhookRow } from '../../db/schema/index';
import type { Env } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';
import {
  containsBuiltInSampleCredential,
  outboundWebhookSecretScope,
  readScopedVaultCredential,
  sealDeliveryPayload,
  sealScopedVaultCredential,
} from '../../infra/credential-storage';
import { maskSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { assertSafeOutboundUrl, isRedirectStatus, safeJsonParse } from '../../infra/http';
import { computeWebhookHmacHex } from './webhooks.callback.service';
import {
  applyWebhookOrderFulfillCasRepo,
  createOutboundWebhookRepo,
  deleteOutboundWebhookRepo,
  findOutboundWebhookByIdRepo,
  listEnabledOutboundWebhooksRepo,
  listOutboundWebhooksRepo,
  recordWebhookDeliveryResultRepo,
  updateOutboundWebhookRepo,
} from './webhooks.repo';

export {
  computeWebhookHmacHex,
  handleExternalFulfillCallback,
  resetInboundWebhookReplayCacheForTest,
} from './webhooks.callback.service';

// 出站同步覆写仅允许履约事件从已支付或刚交付瞬间回填交付凭证，严防非履约事件或并发退款后越权覆写
const WEBHOOK_OUTBOUND_OVERRIDE_STATUSES = ['paid', 'delivered'];
const WEBHOOK_SYNC_OVERRIDE_EVENTS = new Set<BusinessWebhookEvent>(['order.delivered']);
const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;
const MAX_WEBHOOK_FULFILL_PAYLOAD_LEN = 20_000;

/** 流式有界读取出站 Webhook 响应体，防止异常或恶意端点返回超大响应撑爆 Isolate 内存 */
async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const fallback = await res.text().catch(() => '');
    return fallback.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // 忽略连接提前关闭导致的读取异常，返回已收集片段
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function assertSafeWebhookUrl(rawUrl: string): string {
  return assertSafeOutboundUrl(rawUrl).toString();
}

async function mapWebhookDto(env: Env, row: OutboundWebhookRow): Promise<OutboundWebhookDto> {
  const plain = row.secretEnc
    ? await readScopedVaultCredential(
        env,
        row.secretEnc,
        outboundWebhookSecretScope(Number(row.ownerAgentId || 0))
      ).catch(() => '')
    : '';
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    has_secret: Boolean(plain),
    secret_masked: maskSecret(plain),
    events: safeJsonParse<BusinessWebhookEvent[]>(row.eventsJson || '[]', []),
    enabled: Number(row.enabled || 0) === 1,
    allow_fulfill_override: Number(row.allowFulfillOverride || 0) === 1,
    last_status: row.lastStatus ?? null,
    last_error: row.lastError || '',
    last_triggered_at: row.lastTriggeredAt ?? null,
    created_at: row.createdAt,
  };
}

export async function listAdminWebhooks(env: Env): Promise<{ webhooks: OutboundWebhookDto[] }> {
  const rows = await listOutboundWebhooksRepo(createDb(env.DB), 0);
  return { webhooks: await Promise.all(rows.map((r) => mapWebhookDto(env, r))) };
}

export async function createAdminWebhook(
  env: Env,
  input: {
    name: string;
    url: string;
    secret?: string;
    events: BusinessWebhookEvent[];
    enabled?: boolean;
    allow_fulfill_override?: boolean;
  },
  actor?: AuditActorContext
) {
  const db = createDb(env.DB);
  const safeUrl = assertSafeWebhookUrl(input.url);
  const secretEnc = input.secret?.trim()
    ? await sealScopedVaultCredential(env, outboundWebhookSecretScope(0), input.secret.trim())
    : '';
  const created = await createOutboundWebhookRepo(db, {
    ownerAgentId: 0,
    name: input.name.trim(),
    url: safeUrl,
    secretEnc,
    eventsJson: JSON.stringify(Array.from(new Set(input.events))),
    enabled: input.enabled === false ? 0 : 1,
    allowFulfillOverride: input.allow_fulfill_override ? 1 : 0,
  });
  if (actor) {
    await recordAdminAudit(db, actor, {
      action: 'webhook.create',
      targetType: 'outbound_webhook',
      targetId: created.id,
      summary: `新建业务 Webhook：${created.name} -> ${safeUrl}`,
      before: {},
      after: {
        id: created.id,
        url: safeUrl,
        allow_fulfill_override: Boolean(created.allowFulfillOverride),
      },
    });
  }
  return { ok: true, webhook: await mapWebhookDto(env, created) };
}

export async function updateAdminWebhook(
  env: Env,
  id: number,
  input: Partial<{
    name: string;
    url: string;
    secret: string;
    clear_secret: boolean;
    events: BusinessWebhookEvent[];
    enabled: boolean;
    allow_fulfill_override: boolean;
  }>,
  actor?: AuditActorContext
) {
  const db = createDb(env.DB);
  const existing = await findOutboundWebhookByIdRepo(db, id, 0);
  if (!existing) throw Errors.notFound('Webhook 配置不存在');

  const patch: Partial<typeof import('../../db/schema/index').outboundWebhooks.$inferInsert> = {};
  if (input.name !== undefined) patch.name = input.name.trim();
  if (input.url !== undefined) patch.url = assertSafeWebhookUrl(input.url);
  if (input.clear_secret) {
    patch.secretEnc = '';
  } else if (input.secret?.trim()) {
    patch.secretEnc = await sealScopedVaultCredential(
      env,
      outboundWebhookSecretScope(0),
      input.secret.trim()
    );
  }
  if (input.events !== undefined) patch.eventsJson = JSON.stringify(Array.from(new Set(input.events)));
  if (input.enabled !== undefined) patch.enabled = input.enabled ? 1 : 0;
  if (input.allow_fulfill_override !== undefined) {
    patch.allowFulfillOverride = input.allow_fulfill_override ? 1 : 0;
  }

  const updated = await updateOutboundWebhookRepo(db, id, 0, patch);
  if (!updated) throw Errors.notFound('Webhook 配置不存在');
  if (actor) {
    await recordAdminAudit(db, actor, {
      action: 'webhook.update',
      targetType: 'outbound_webhook',
      targetId: id,
      summary: `更新业务 Webhook：${updated.name} -> ${updated.url}`,
      before: { url: existing.url, allow_fulfill_override: Boolean(existing.allowFulfillOverride) },
      after: { url: updated.url, allow_fulfill_override: Boolean(updated.allowFulfillOverride) },
    });
  }
  return { ok: true, webhook: await mapWebhookDto(env, updated) };
}

export async function deleteAdminWebhook(env: Env, id: number, actor?: AuditActorContext) {
  const db = createDb(env.DB);
  const existing = await findOutboundWebhookByIdRepo(db, id, 0);
  const deleted = await deleteOutboundWebhookRepo(db, id, 0);
  if (!deleted) throw Errors.notFound('Webhook 配置不存在');
  if (actor) {
    await recordAdminAudit(db, actor, {
      action: 'webhook.delete',
      targetType: 'outbound_webhook',
      targetId: id,
      summary: `删除业务 Webhook：${existing?.name ?? `#${id}`}`,
      before: existing ? { id, name: existing.name, url: existing.url } : {},
      after: {},
    });
  }
  return { ok: true };
}

/** 向单个出站 Webhook 发送签名事件，并支持外部响应回填交付凭证 */
async function deliverSingleWebhook(
  env: Env,
  row: OutboundWebhookRow,
  event: BusinessWebhookEvent,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; status: number; error: string; fulfillPayload?: string }> {
  const db = createDb(env.DB);
  const bodyText = JSON.stringify({ event, timestamp: new Date().toISOString(), data: payload });
  const ts = String(Math.floor(Date.now() / 1000));
  const deliveryId = crypto.randomUUID();
  const secret = row.secretEnc
    ? await readScopedVaultCredential(
        env,
        row.secretEnc,
        outboundWebhookSecretScope(Number(row.ownerAgentId || 0))
      ).catch(() => '')
    : '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-AcctHub-Event': event,
    'X-AcctHub-Delivery-Id': deliveryId,
    'X-AcctHub-Timestamp': ts,
    'User-Agent': 'AcctHub-Webhook/2.0',
  };
  if (secret) {
    headers['X-AcctHub-Signature'] = `sha256=${await computeWebhookHmacHex(secret, ts, bodyText)}`;
  }

  try {
    const safeUrl = assertSafeOutboundUrl(row.url).toString();
    const res = await fetch(safeUrl, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers,
      body: bodyText,
    });
    if (isRedirectStatus(res.status)) {
      void res.body?.cancel();
      const errMsg = `安全拦截：出站 Webhook 拒绝 HTTP ${res.status} 重定向`;
      await recordWebhookDeliveryResultRepo(db, row.id, res.status, errMsg);
      return { ok: false, status: res.status, error: errMsg };
    }
    const text = await readBoundedResponseText(res, MAX_WEBHOOK_RESPONSE_BYTES);
    let errMsg = res.ok ? '' : `HTTP ${res.status}: ${text.slice(0, 160)}`;

    let fulfillPayload: string | undefined;
    if (
      res.ok &&
      !payload.test &&
      WEBHOOK_SYNC_OVERRIDE_EVENTS.has(event) &&
      Number(row.allowFulfillOverride || 0) === 1 &&
      text.trim().startsWith('{')
    ) {
      const json = safeJsonParse<{ delivered_payload?: string }>(text, {});
      if (typeof json.delivered_payload === 'string' && json.delivered_payload.trim()) {
        const candidate = json.delivered_payload.trim();
        const requiredQty = Math.max(1, Number(payload.quantity || 1));
        const candidateLines =
          requiredQty > 1
            ? candidate
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        if (candidate.length > MAX_WEBHOOK_FULFILL_PAYLOAD_LEN) {
          errMsg = `出站回填凭证超过最大长度限制（${MAX_WEBHOOK_FULFILL_PAYLOAD_LEN} 字符）`;
        } else if (containsBuiltInSampleCredential(candidate)) {
          errMsg = '出站回填凭证包含内置演示样本卡密，已拒绝覆写';
        } else if (
          requiredQty > 1 &&
          (candidateLines.length < requiredQty || new Set(candidateLines).size < requiredQty)
        ) {
          errMsg = `出站回填凭证数量或唯一性不足订单购买件数（需至少 ${requiredQty} 条不同凭证），已拒绝覆写`;
        } else {
          fulfillPayload = candidate;
        }
      }
    }
    await recordWebhookDeliveryResultRepo(db, row.id, res.status, errMsg);
    return { ok: res.ok && !errMsg, status: res.status, error: errMsg, fulfillPayload };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '网络请求失败';
    await recordWebhookDeliveryResultRepo(db, row.id, 0, msg);
    return { ok: false, status: 0, error: msg };
  }
}

export async function testAdminWebhook(env: Env, id: number) {
  const row = await findOutboundWebhookByIdRepo(createDb(env.DB), id, 0);
  if (!row) throw Errors.notFound('Webhook 配置不存在');
  const res = await deliverSingleWebhook(env, row, 'order.delivered', {
    test: true,
    order_no: 'AH-TEST-WEBHOOK',
    product_title: '测试商品',
    quantity: 1,
    total_amount: 19.9,
  });
  return { ok: res.ok, status: res.status, error: res.error };
}

/** 广播业务出站事件（并行投递 + 外部同步返回 delivered_payload 时严格按状态前置与无在途退款守卫 CAS 覆写） */
export async function dispatchBusinessWebhookEvent(
  env: Env,
  event: BusinessWebhookEvent,
  payload: Record<string, unknown> & { order_no?: string }
): Promise<{ deliveredPayloadOverride?: string }> {
  const db = createDb(env.DB);
  const hooks = await listEnabledOutboundWebhooksRepo(db, 0);
  const matchingHooks = hooks.filter((hook) => {
    const subscribed = safeJsonParse<string[]>(hook.eventsJson || '[]', []);
    return subscribed.includes(event);
  });

  const settled = await Promise.allSettled(
    matchingHooks.map((hook) => deliverSingleWebhook(env, hook, event, payload))
  );
  let override: string | undefined;
  for (const item of settled) {
    if (item.status === 'fulfilled' && item.value.fulfillPayload) {
      override = item.value.fulfillPayload;
      break;
    }
  }

  if (override && !payload.test && payload.order_no && WEBHOOK_SYNC_OVERRIDE_EVENTS.has(event)) {
    const sealed = await sealDeliveryPayload(env, payload.order_no, override);
    const applied = await applyWebhookOrderFulfillCasRepo(
      db,
      payload.order_no,
      WEBHOOK_OUTBOUND_OVERRIDE_STATUSES,
      sealed
    );
    if (!applied) {
      override = undefined;
    }
  }

  return { deliveredPayloadOverride: override };
}
