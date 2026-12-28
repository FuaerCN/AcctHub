import { createHmac } from 'node:crypto';
import { z } from 'zod';

const line = z
  .string()
  .max(500)
  .regex(/^[^\r\n]*$/);
const event = z.enum(['order.created', 'order.delivered', 'order.refunded']);
export const hook = z.strictObject({
  name: line.min(1).max(64),
  url: line.min(1),
  secret: line.optional(),
  events: z.array(event).min(1).max(3),
  enabled: z.boolean().default(true),
  allow_fulfill_override: z.literal(false).default(false),
});
export const notify = z.strictObject({
  tg_chat_id: line,
  tg_bot_token: line,
  webhook_url: line,
  events: z
    .array(z.enum(['new_order', 'new_ticket', 'low_stock', 'withdrawal', 'restock', 'upstream_alert']))
    .max(6),
  low_stock_threshold: z.int().nonnegative().max(1000000),
});
const addr = z.union([z.literal(''), z.email()]);
export const mail = z.strictObject({
  enabled: z.boolean(),
  auto_send_order: z.boolean(),
  auto_send_restock: z.boolean(),
  provider: z.enum(['resend', 'brevo', 'mailgun', 'custom_webhook']),
  from_name: line.max(100),
  from_email: addr,
  reply_to: addr,
  api_key: line,
  api_endpoint: line,
  mailgun_domain: line,
  footer_note: z.string().max(3000),
  order_email_subject_tpl: line,
  order_email_body_tpl: z.string().max(20000),
});
export const ai = z.strictObject({
  provider: z.enum(['openai_compatible', 'anthropic', 'gemini']),
  base_url: line,
  api_key: line,
  model: line
    .min(1)
    .max(120)
    .regex(/^[\w.\-:/]+$/),
  temperature: z.number().min(0).max(1.2),
  system_prompt: z.string().max(4000),
});
const product = z
  .object({
    title: line.min(1),
    title_en: line,
    subtitle: line,
    subtitle_en: line,
    tags: z.array(line.max(32)).max(20),
    summary_markdown: z.string().max(4000),
    detail_markdown: z.string().max(50000),
    risk_notice: z.string().max(4000),
    faq: z.array(z.object({ q: line.max(240), a: z.string().max(2000) })).max(20),
  })
  .partial();
export const optimize = z.strictObject({
  scope: z.enum(['all', 'titles', 'detail', 'faq']).default('all'),
  tone: z.enum(['editorial', 'conversion', 'technical']).default('editorial'),
  instruction: z.string().max(500).optional(),
  product: product.extend({
    title: line.min(1),
    category_name: line.optional(),
    delivery_type: line.optional(),
    base_price: z.number().nonnegative().optional(),
  }),
});
const suggestion = product.extend({ reasoning: z.string().max(4000).optional() });
export class InvalidIntegration extends Error {}
export class RemoteFailure extends Error {}
const presets = [
  'https://api.openai.com/v1',
  'https://api.deepseek.com/v1',
  'https://api.anthropic.com',
  'https://generativelanguage.googleapis.com/v1beta',
  'https://openrouter.ai/api/v1',
];
export function endpoint(tenant: string, url: string, kind = 'hook') {
  if (!URL.canParse(url)) throw new InvalidIntegration();
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search)
    throw new InvalidIntegration();
  if (kind === 'ai' && presets.includes(url)) return url;
  const destinations = z
    .array(z.object({ tenant: z.uuid(), url: z.string() }))
    .parse(JSON.parse(process.env.STORE_INTEGRATION_ENDPOINTS || '[]'));
  if (!destinations.some((d) => d.tenant === tenant && d.url === url)) throw new InvalidIntegration();
  return url;
}
async function send(url: string, headers: Record<string, string>, body: string, json = false) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  if (!res) throw new RemoteFailure();
  if (!json || !res.ok) {
    await res.body?.cancel();
    return { status: res.status, data: null };
  }
  const reader = res.body?.getReader();
  if (!reader) throw new RemoteFailure();
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > 262144) throw new RemoteFailure();
      chunks.push(part.value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return { status: res.status, data };
  } catch {
    throw new RemoteFailure();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export const good = (status: number) => status >= 200 && status < 300;
export async function webhook(
  tenant: string,
  h: z.infer<typeof hook>,
  id: string,
  scene: string,
  order: string
) {
  const body = JSON.stringify({ id, event: scene, order_no: order });
  const headers: Record<string, string> = { 'Idempotency-Key': id };
  if (h.secret) {
    const stamp = String(Math.floor(Date.now() / 1000));
    headers['X-AcctHub-Timestamp'] = stamp;
    headers['X-AcctHub-Signature'] =
      `v1=${createHmac('sha256', h.secret).update(`${stamp}.${body}`).digest('hex')}`;
  }
  return (await send(endpoint(tenant, h.url), headers, body)).status;
}
export async function alert(
  tenant: string,
  c: z.infer<typeof notify>,
  id: string,
  scene: string,
  ref: string,
  only?: string
) {
  const text = `AcctHub · ${scene} ${ref}`;
  let sentTelegram = false,
    sentWebhook = false;
  if (c.tg_bot_token && c.tg_chat_id && only !== 'webhook') {
    if (!/^\d+:[\w-]+$/.test(c.tg_bot_token)) throw new InvalidIntegration();
    const result = await send(
      `https://api.telegram.org/bot${c.tg_bot_token}/sendMessage`,
      {},
      JSON.stringify({ chat_id: c.tg_chat_id, text }),
      true
    ).catch(() => null);
    sentTelegram = z.object({ ok: z.literal(true) }).safeParse(result?.data).success;
  }
  if (c.webhook_url && only !== 'telegram') {
    const result = await send(
      endpoint(tenant, c.webhook_url),
      { 'Idempotency-Key': id },
      JSON.stringify({ id, event: scene, reference: ref, text })
    ).catch(() => null);
    sentWebhook = !!result && good(result.status);
  }
  return { sentTelegram, sentWebhook };
}
export async function email(
  tenant: string,
  c: z.infer<typeof mail>,
  id: string,
  scene: string,
  to: string,
  order: string
) {
  if (!c.api_key || !c.from_email || !z.email().safeParse(to).success) throw new InvalidIntegration();
  const template = (s: string) => s.replaceAll('{{order_no}}', order).replaceAll('{{email}}', to);
  const subject =
    scene === 'risk.review'
      ? 'AcctHub 订单待审核'
      : scene === 'test'
        ? 'AcctHub 邮件测试'
        : scene === 'mail.restock'
          ? '商品已补货'
          : template(c.order_email_subject_tpl || '订单已交付 {{order_no}}');
  const text = [
    scene === 'risk.review'
      ? `订单 ${order} 触发审核，请登录店铺核实。`
      : scene === 'test'
        ? '测试邮件'
        : scene === 'mail.restock'
          ? '请登录商城查看库存。'
          : template(c.order_email_body_tpl || '订单 {{order_no}} 已交付，请登录商城查看。'),
    c.footer_note,
  ].join('\n');
  const from = c.from_name ? `${c.from_name} <${c.from_email}>` : c.from_email;
  const headers: Record<string, string> = { 'Idempotency-Key': id, Authorization: `Bearer ${c.api_key}` };
  let url = 'https://api.resend.com/emails',
    body = JSON.stringify({ from, to: [to], subject, text, reply_to: c.reply_to || undefined });
  if (c.provider === 'custom_webhook') url = endpoint(tenant, c.api_endpoint);
  if (c.provider === 'brevo') {
    url = 'https://api.brevo.com/v3/smtp/email';
    delete headers.Authorization;
    headers['api-key'] = c.api_key;
    body = JSON.stringify({
      sender: { email: c.from_email, name: c.from_name || undefined },
      to: [{ email: to }],
      replyTo: c.reply_to ? { email: c.reply_to } : undefined,
      subject,
      textContent: text,
    });
  }
  if (c.provider === 'mailgun') {
    if (!/^[\w.-]+$/.test(c.mailgun_domain)) throw new InvalidIntegration();
    url = `https://api.mailgun.net/v3/${c.mailgun_domain}/messages`;
    headers.Authorization = `Basic ${Buffer.from(`api:${c.api_key}`).toString('base64')}`;
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams({
      from,
      to,
      subject,
      text,
      ...(c.reply_to ? { 'h:Reply-To': c.reply_to } : {}),
    }).toString();
  }
  return { subject, status: (await send(url, headers, body)).status };
}
export async function generate(tenant: string, config: z.infer<typeof ai>, input?: z.infer<typeof optimize>) {
  if (!config.api_key) throw new InvalidIntegration();
  const base = endpoint(tenant, config.base_url, 'ai'),
    { model, temperature, provider } = config;
  const text = input
    ? `仅返回 JSON 对象，按 scope 优化以下商品信息并保留原有字段名，禁止虚构事实。\n${JSON.stringify(input)}`
    : '请回复 OK';
  const messages = [{ role: 'user', content: text }];
  let url = `${base}/chat/completions`;
  let body: unknown = {
    model,
    temperature,
    messages: [{ role: 'system', content: config.system_prompt }, ...messages],
  };
  let headers: Record<string, string> = { Authorization: `Bearer ${config.api_key}` };
  if (provider === 'anthropic') {
    url = `${base}/v1/messages`;
    headers = { 'x-api-key': config.api_key, 'anthropic-version': '2023-06-01' };
    body = { model, temperature, max_tokens: 4096, system: config.system_prompt, messages };
  }
  if (provider === 'gemini') {
    url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    headers = { 'x-goog-api-key': config.api_key };
    body = {
      systemInstruction: { parts: [{ text: config.system_prompt }] },
      contents: [{ parts: [{ text }] }],
      generationConfig: { temperature },
    };
  }
  const start = Date.now(),
    { data } = await send(url, headers, JSON.stringify(body), true);
  try {
    const parts = z.array(z.object({ text: z.string() }));
    const reply =
      provider === 'anthropic'
        ? z.object({ content: parts }).parse(data).content[0].text
        : provider === 'gemini'
          ? z.object({ candidates: z.array(z.object({ content: z.object({ parts }) })) }).parse(data)
              .candidates[0].content.parts[0].text
          : z
              .object({ choices: z.array(z.object({ message: z.object({ content: z.string() }) })) })
              .parse(data).choices[0].message.content;
    const info = { ok: true, model, provider, duration_ms: Date.now() - start };
    if (!input) return { ...info, reply: reply.slice(0, 500) };
    const result = suggestion.parse(
      JSON.parse(reply.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, ''))
    );
    if (!Object.keys(result).length) throw new RemoteFailure();
    return { ...info, suggestion: result };
  } catch {
    throw new RemoteFailure();
  }
}
