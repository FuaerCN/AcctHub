import { z } from 'zod';
import { OAUTH_PROVIDERS } from '../../apps/web/classic/shared/constants/enums';
import { setConnectorAdapter } from '../../apps/web/classic/src/api/connectors';
import { getAuthScope } from '../../apps/web/classic/src/api/http';
import { setPreviewSettings } from '../../apps/web/classic/src/api/presentation';

// 仅保留非敏感设置和是否已填写凭据，不保存提交的密钥，不发起外部请求。
const emptyKey = { has_api_key: false, api_key_masked: '' };
function initial() {
  return {
    oauth: {
      callback_base_url: location.origin,
      providers: OAUTH_PROVIDERS.map((provider) => ({
        provider,
        enabled: false,
        client_id: '',
        has_secret: false,
        secret_masked: '',
        callback_path: `/api/auth/oauth/${provider}/callback`,
      })),
    },
    ai: {
      provider: 'openai_compatible',
      model: 'gpt-5-mini',
      base_url: 'https://api.openai.com/v1',
      temperature: 0.7,
      system_prompt: '',
      ...emptyKey,
    },
    mail: {
      owner_agent_id: 0,
      enabled: false,
      auto_send_order: false,
      auto_send_restock: false,
      provider: 'resend',
      from_name: '',
      from_email: '',
      reply_to: '',
      ...emptyKey,
      api_endpoint: '',
      mailgun_domain: '',
      footer_note: '',
      order_email_subject_tpl: '',
      order_email_body_tpl: '',
      updated_at: '',
    },
    notify: {
      tg_has_token: false,
      tg_token_masked: '',
      tg_chat_id: '',
      webhook_url: '',
      events: ['new_order', 'new_ticket', 'low_stock', 'withdrawal', 'restock'],
      low_stock_threshold: 3,
    },
    next: 1,
    logs: [] as Record<string, unknown>[],
    webhooks: [] as Array<{ id: number; last_status: number | null; last_triggered_at: string | null }>,
  };
}
let scope = '',
  states = [initial(), initial()];
setConnectorAdapter((path, payload, branch) => {
  const id = getAuthScope() + new Date().toISOString().slice(0, 10);
  if (id !== scope) {
    scope = id;
    states = [initial(), initial()];
  }
  const s = states[Number(branch)],
    now = new Date().toISOString();
  const { api_key, secret, tg_bot_token, clear_api_key, clear_tg_token, ...patch } = z
    .record(z.string(), z.unknown())
    .parse(payload ?? {});
  switch (path) {
    case 'mail':
      return { config: s.mail, logs: s.logs };
    case 'mail/save':
    case 'ai/save': {
      const config = path === 'mail/save' ? s.mail : s.ai;
      const present = !clear_api_key && !!(api_key || config.has_api_key);
      Object.assign(config, patch, {
        has_api_key: present,
        api_key_masked: present ? '••••••••' : '',
        updated_at: now,
      });
      return { ok: true, config };
    }
    case 'mail/test':
    case 'mail/resend': {
      const to = patch.to_email ?? 'member@example.invalid';
      const disabled = !s.mail.enabled && path === 'mail/resend';
      if (!disabled)
        s.logs.unshift({
          id: s.next++,
          owner_agent_id: 0,
          order_no: patch.order ?? '',
          to_email: to,
          subject: 'AcctHub',
          provider: s.mail.provider,
          scene: path,
          status: 'sent',
          error_message: '',
          created_at: now,
        });
      s.logs.length = Math.min(s.logs.length, 50);
      return { ok: true, provider: s.mail.provider, to, mail_status: disabled ? 'disabled' : 'sent' };
    }
    case 'ai':
      return { config: s.ai };
    case 'ai/test':
      return { ok: true, provider: s.ai.provider, model: s.ai.model, duration_ms: 0, reply: 'OK' };
    case 'ai/optimize': {
      const p = z.object({ title: z.string(), tags: z.array(z.string()).optional() }).parse(patch.product);
      const faq = [{ q: '在哪里查看商品？', a: '请在订单中心查看交付状态。' }];
      const titles = { title: p.title.trim(), tags: [...new Set(p.tags ?? [])] };
      const detail = {
        detail_markdown: `## ${p.title}\n\n请在下单前确认服务期限及售后说明。\n\n- 购买后在订单中心查看进度\n- 如需帮助可提交工单`,
      };
      return {
        ok: true,
        provider: s.ai.provider,
        model: s.ai.model,
        duration_ms: 0,
        suggestion:
          patch.scope === 'titles'
            ? titles
            : patch.scope === 'faq'
              ? { faq }
              : patch.scope === 'detail'
                ? detail
                : { ...titles, ...detail, faq },
      };
    }
    case 'oauth':
      return s.oauth;
    case 'oauth/save': {
      const input = z
        .object({
          callback_base_url: z.string().optional(),
          providers: z.record(
            z.string(),
            z.object({
              client_id: z.string().optional(),
              enabled: z.boolean(),
              clear_secret: z.boolean().optional(),
              client_secret: z.string().optional(),
            })
          ),
        })
        .parse(patch);
      s.oauth.callback_base_url = input.callback_base_url || location.origin;
      for (const item of s.oauth.providers) {
        const values = input.providers[item.provider];
        if (!values) continue;
        item.enabled = values.enabled;
        item.client_id = values.client_id ?? item.client_id;
        item.has_secret = !values.clear_secret && !!(values.client_secret || item.has_secret);
        item.secret_masked = item.has_secret ? '••••••••' : '';
      }
      return s.oauth;
    }
    case 'notify/risk':
      return { ok: true, mail_sent_count: s.mail.enabled ? 1 : 0, event_id: s.next++ };
    case 'fx':
      return { ok: true, snapshot: { usd_cny: 6.7, usdt_cny: 6.72, updated_at: now, source: 'Sandbox' } };
    case 'notify':
      return { config: s.notify };
    case 'notify/save': {
      const present = !clear_tg_token && !!(tg_bot_token || s.notify.tg_has_token);
      Object.assign(s.notify, patch, { tg_has_token: present, tg_token_masked: present ? '••••••••' : '' });
      return { ok: true };
    }
    case 'notify/test':
      return {
        ok: true,
        sentTelegram: !!(s.notify.tg_has_token && s.notify.tg_chat_id),
        sentWebhook: !!s.notify.webhook_url,
      };
    case 'hook':
      return { webhooks: s.webhooks };
    case 'hook/save': {
      const webhook = {
        enabled: true,
        allow_fulfill_override: false,
        ...patch,
        id: s.next++,
        has_secret: !!secret,
        secret_masked: secret ? '••••••••' : '',
        last_status: null,
        last_error: '',
        last_triggered_at: null,
        created_at: now,
      };
      s.webhooks.unshift(webhook);
      return { ok: true, webhook };
    }
    case 'hook/remove':
    case 'hook/test': {
      const hook = s.webhooks.find((h) => h.id === patch.id);
      if (!hook) throw new Error('STALE');
      if (path === 'hook/remove') s.webhooks = s.webhooks.filter((h) => h !== hook);
      else {
        hook.last_status = 200;
        hook.last_triggered_at = now;
      }
      return { ok: true, status: 200, error: '' };
    }
    default:
      throw new Error('INVALID');
  }
});

let displayScope = '',
  display: Record<string, string> = {};
setPreviewSettings((values) => {
  const next = getAuthScope() + new Date().toISOString().slice(0, 10);
  if (next !== displayScope) {
    displayScope = next;
    display = {};
  }
  if (values) display = { ...display, ...values };
  return { ...display };
});
