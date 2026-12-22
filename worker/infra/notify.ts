import { inArray } from 'drizzle-orm';
import { siteSettings } from '../db/schema/index';
import type { Env } from '../env';
import { createDb } from './db';
import { assertSafeOutboundUrl, isRedirectStatus } from './http';
import { readSiteCredential } from './site-credential';

export const VALID_OPS_NOTIFY_EVENTS = [
  'new_order',
  'new_ticket',
  'low_stock',
  'withdrawal',
  'restock',
  'upstream_alert',
] as const;

export type OpsNotifyEvent = (typeof VALID_OPS_NOTIFY_EVENTS)[number];

const VALID_OPS_EVENT_SET = new Set<string>(VALID_OPS_NOTIFY_EVENTS);
const TELEGRAM_MAX_TEXT_LEN = 3900;

export interface OpsNotifyConfig {
  tgBotToken: string;
  tgChatId: string;
  webhookUrl: string;
  events: OpsNotifyEvent[];
  lowStockThreshold: number;
}

const OPS_NOTIFY_KEYS = [
  'notify_tg_bot_token',
  'notify_tg_chat_id',
  'notify_webhook_url',
  'notify_events_json',
  'notify_low_stock_threshold',
] as const;

export function sanitizeOpsNotifyEvents(rawEvents: unknown): OpsNotifyEvent[] {
  if (!Array.isArray(rawEvents)) return [...VALID_OPS_NOTIFY_EVENTS];
  const out: OpsNotifyEvent[] = [];
  const seen = new Set<string>();
  for (const item of rawEvents) {
    if (typeof item === 'string' && VALID_OPS_EVENT_SET.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item as OpsNotifyEvent);
    }
  }
  return out;
}

/** 读取运维告警通道与事件订阅配置（100% Drizzle ORM） */
export async function getOpsNotifyConfig(env: Env): Promise<OpsNotifyConfig> {
  const rows = await createDb(env.DB)
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [...OPS_NOTIFY_KEYS]));

  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.key === 'notify_tg_bot_token' ? r.value || '' : (r.value || '').trim();

  let events: OpsNotifyEvent[] = [...VALID_OPS_NOTIFY_EVENTS];
  if (map.notify_events_json) {
    try {
      const parsed = JSON.parse(map.notify_events_json);
      if (Array.isArray(parsed)) events = sanitizeOpsNotifyEvents(parsed);
    } catch (err) {
      console.warn('Invalid notify_events_json:', err instanceof Error ? err.message : String(err));
    }
  }

  return {
    tgBotToken: await readSiteCredential(env, 'notify_tg_bot_token', map.notify_tg_bot_token || ''),
    tgChatId: map.notify_tg_chat_id || '',
    webhookUrl: map.notify_webhook_url || '',
    events,
    lowStockThreshold: Math.max(0, Number(map.notify_low_stock_threshold ?? 3) || 3),
  };
}

/**
 * 向配置的 Telegram Bot 与通用 JSON Webhook 派发运维告警。
 * 严格吞并网络异常确保核心业务主流程稳定运行。
 */
export async function dispatchOpsNotification(
  env: Env,
  event: OpsNotifyEvent,
  title: string,
  lines: string[],
  force = false
): Promise<{ sentTelegram: boolean; sentWebhook: boolean; errors: string[] }> {
  const cfg = await getOpsNotifyConfig(env);
  const errors: string[] = [];
  let sentTelegram = false;
  let sentWebhook = false;

  if (!force && !cfg.events.includes(event)) {
    return { sentTelegram, sentWebhook, errors };
  }

  const fullText = [`【${title}】`, ...lines].join('\n');
  const tgText =
    fullText.length > TELEGRAM_MAX_TEXT_LEN
      ? `${fullText.slice(0, TELEGRAM_MAX_TEXT_LEN)}\n...(已截断)`
      : fullText;

  if (cfg.tgBotToken && cfg.tgChatId) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${encodeURIComponent(cfg.tgBotToken)}/sendMessage`,
        {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            chat_id: cfg.tgChatId,
            text: tgText,
            disable_web_page_preview: true,
          }),
        }
      );
      await res.body?.cancel().catch(() => undefined);
      if (isRedirectStatus(res.status)) errors.push('Telegram 拒绝重定向');
      else if (res.ok) sentTelegram = true;
      else errors.push(`Telegram HTTP ${res.status}`);
    } catch {
      errors.push('Telegram 请求失败');
    }
  }

  if (cfg.webhookUrl && /^https?:\/\//i.test(cfg.webhookUrl)) {
    try {
      const safeUrl = assertSafeOutboundUrl(cfg.webhookUrl).toString();
      const res = await fetch(safeUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'AcctHub-OpsNotify/2.0',
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          event,
          title,
          text: tgText,
          lines,
          timestamp: new Date().toISOString(),
        }),
      });
      await res.body?.cancel().catch(() => undefined);
      if (isRedirectStatus(res.status)) errors.push('Webhook 拒绝重定向');
      else if (res.ok) sentWebhook = true;
      else errors.push(`Webhook HTTP ${res.status}`);
    } catch (err) {
      errors.push(`Webhook: ${err instanceof Error ? err.message : 'failed'}`);
    }
  }

  return { sentTelegram, sentWebhook, errors };
}
