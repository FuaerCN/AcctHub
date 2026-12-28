import { z } from 'zod';
import { api } from '../../../shop';
import { AI_PROVIDERS, BUSINESS_WEBHOOK_EVENTS, MAIL_PROVIDERS } from '../../shared/constants/enums';
import { session } from './orders.api';

type Call = (path: string, payload: unknown, branch: boolean) => unknown;
let override: Call | undefined;
export function setConnectorAdapter(adapter: Call) {
  override = adapter;
}
export async function call<T>(
  schema: z.ZodType<T>,
  path: string,
  payload?: unknown,
  token: () => string = session
) {
  if (__ACCTHUB_SANDBOX__ && override) return schema.parse(await override(path, payload, token !== session));
  return api(
    schema,
    token(),
    `/manage/connectors/${path}`,
    payload === undefined ? undefined : { method: 'POST', body: JSON.stringify(payload) }
  );
}
const str = z.string(),
  flag = z.boolean(),
  ok = z.object({ ok: flag });
const credential = { has_api_key: flag, api_key_masked: str };
const config = z.object({
  owner_agent_id: z.number(),
  enabled: flag,
  auto_send_order: flag,
  auto_send_restock: flag,
  provider: z.enum(MAIL_PROVIDERS),
  from_name: str,
  from_email: str,
  reply_to: str,
  ...credential,
  api_endpoint: str,
  mailgun_domain: str,
  footer_note: str,
  order_email_subject_tpl: str,
  order_email_body_tpl: str,
  updated_at: str,
});
const log = z.object({
  id: z.number(),
  owner_agent_id: z.number(),
  order_no: str,
  to_email: str,
  subject: str,
  provider: str,
  scene: str,
  status: str,
  error_message: str,
  created_at: str,
});
export function mailApi(token: () => string) {
  return {
    getMailConfig: () => call(z.object({ config, logs: z.array(log) }), 'mail', undefined, token),
    updateMailConfig: (input: Record<string, unknown>) =>
      call(ok.extend({ config }), 'mail/save', input, token),
    sendTestMail: (to_email: string) =>
      call(ok.extend({ provider: str.optional() }), 'mail/test', { to_email }, token),
    resendOrderEmail: (order: string) =>
      call(
        ok.extend({ to: str, mail_status: z.enum(['pending', 'sent', 'disabled', 'failed']) }),
        'mail/resend',
        { order },
        token
      ),
  };
}
const notice = z.object({
  tg_has_token: flag,
  tg_token_masked: str,
  tg_chat_id: str,
  webhook_url: str,
  events: z.array(str),
  low_stock_threshold: z.number(),
});
export const notifySettings = () => call(z.object({ config: notice }), 'notify');
export const notifyApi = {
  updateNotifyConfig: (payload: {
    tg_bot_token?: string;
    clear_tg_token?: boolean;
    tg_chat_id?: string;
    webhook_url?: string;
    events?: string[];
    low_stock_threshold?: number;
  }) => call(ok, 'notify/save', payload),
  testNotify: () => call(ok.extend({ sentTelegram: flag, sentWebhook: flag }), 'notify/test', {}),
};
const hook = z.object({
  id: z.number(),
  name: str,
  url: str,
  has_secret: flag,
  secret_masked: str,
  events: z.array(z.enum(BUSINESS_WEBHOOK_EVENTS)),
  enabled: flag,
  allow_fulfill_override: flag,
  last_status: z.number().nullable(),
  last_error: str,
  last_triggered_at: str.nullable(),
  created_at: str,
});
export const hookApi = {
  listWebhooks: () => call(z.object({ webhooks: z.array(hook) }), 'hook'),
  createWebhook: (input: {
    name: string;
    url: string;
    secret?: string;
    events: Array<(typeof BUSINESS_WEBHOOK_EVENTS)[number]>;
    enabled?: boolean;
    allow_fulfill_override?: boolean;
  }) => call(ok.extend({ webhook: hook }), 'hook/save', input),
  deleteWebhook: (id: number) => call(ok, 'hook/remove', { id }),
  testWebhook: (id: number) => call(ok.extend({ status: z.number(), error: str }), 'hook/test', { id }),
};
export const aiConfig = z.object({
  provider: z.enum(AI_PROVIDERS),
  base_url: str,
  model: str,
  temperature: z.number(),
  system_prompt: str,
  ...credential,
});
export const aiResult = ok.extend({ provider: z.enum(AI_PROVIDERS), model: str, duration_ms: z.number() });
export const suggestion = z
  .object({
    title: str,
    title_en: str,
    subtitle: str,
    subtitle_en: str,
    tags: z.array(str),
    summary_markdown: str,
    detail_markdown: str,
    risk_notice: str,
    faq: z.array(z.object({ q: str, a: str })),
    reasoning: str,
  })
  .partial();

const rates = z.object({
  ok: z.boolean(),
  snapshot: z.object({
    usd_cny: z.number().positive(),
    usdt_cny: z.number().positive(),
    updated_at: z.string(),
    source: z.string(),
  }),
  guardMessage: z.string().optional(),
});
export async function syncFx() {
  if (__ACCTHUB_SANDBOX__) return call(rates, 'fx', {});
  const data = await api(
    z.object({
      status: z.string(),
      quote: z.object({ asOf: z.string(), rates: z.object({ USD: z.string().optional() }) }).optional(),
    }),
    '',
    '/fx'
  );
  if (data.status !== 'ready' || !data.quote?.rates.USD) throw new Error('UNAVAILABLE');
  const crypto = await api(
    z.object({ value: z.string(), source: z.string() }),
    session(),
    '/manage/usdt/rate'
  );
  return rates.parse({
    ok: true,
    snapshot: {
      usd_cny: Number((1 / Number(data.quote.rates.USD)).toFixed(6)),
      usdt_cny: Number(crypto.value) / 10000,
      updated_at: data.quote.asOf,
      source: `FX / ${crypto.source}`,
    },
  });
}
