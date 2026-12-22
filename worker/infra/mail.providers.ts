import { toBase64Utf8 } from './crypto';
import type { MailMessage, SiteMailConfigRecord } from './mail';
import { assertSafeMailEndpoint } from './mail.endpoint';

function stripHeaderCrLf(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function formatRfc5322FromHeader(fromName: string, fromEmail: string): string {
  const cleanEmail = stripHeaderCrLf(fromEmail);
  const cleanName = stripHeaderCrLf(fromName);
  if (!cleanName) return cleanEmail;
  if (/[()<>@,;:\\".[\]]/.test(cleanName)) {
    const escaped = cleanName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}" <${cleanEmail}>`;
  }
  return `${cleanName} <${cleanEmail}>`;
}

/** 按所选发信服务商（Resend / Brevo / Mailgun / Custom Webhook）投递邮件 */
export async function sendEmailViaProvider(
  cfg: SiteMailConfigRecord,
  params: MailMessage
): Promise<Response> {
  const cleanFromEmail = stripHeaderCrLf(cfg.from_email);
  const cleanFromName = stripHeaderCrLf(cfg.from_name || '');
  const cleanReplyTo = cfg.reply_to ? stripHeaderCrLf(cfg.reply_to) : '';
  const cleanTo = stripHeaderCrLf(params.to);
  const cleanSubject = stripHeaderCrLf(params.subject);
  const fromDisplay = formatRfc5322FromHeader(cleanFromName, cleanFromEmail);
  const cleanApiKey = stripHeaderCrLf(cfg.api_key || '');

  // Workers 拒绝 redirect: 'error'，手动模式下交由调用方将 3xx 判定为失败。
  const options = { signal: AbortSignal.timeout(10_000), redirect: 'manual' } as const;
  const idempotencyHeader: Record<string, string> = params.idempotencyKey
    ? { 'Idempotency-Key': stripHeaderCrLf(params.idempotencyKey) }
    : {};

  if (cfg.provider === 'resend') {
    return fetch('https://api.resend.com/emails', {
      ...options,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanApiKey}`,
        ...idempotencyHeader,
      },
      body: JSON.stringify({
        from: fromDisplay,
        to: [cleanTo],
        ...(cleanReplyTo ? { reply_to: cleanReplyTo } : {}),
        subject: cleanSubject,
        html: params.html,
        text: params.text,
      }),
    });
  }

  if (cfg.provider === 'brevo') {
    return fetch('https://api.brevo.com/v3/smtp/email', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': cleanApiKey },
      body: JSON.stringify({
        sender: { name: cleanFromName || 'Order Delivery', email: cleanFromEmail },
        to: [{ email: cleanTo }],
        ...(cleanReplyTo ? { replyTo: { email: cleanReplyTo } } : {}),
        subject: cleanSubject,
        htmlContent: params.html,
        textContent: params.text,
      }),
    });
  }

  if (cfg.provider === 'mailgun') {
    const form = new URLSearchParams();
    form.set('from', fromDisplay);
    form.set('to', cleanTo);
    if (cleanReplyTo) form.set('h:Reply-To', cleanReplyTo);
    form.set('subject', cleanSubject);
    form.set('html', params.html);
    form.set('text', params.text);
    const base = cfg.api_endpoint
      ? assertSafeMailEndpoint(cfg.api_endpoint)
      : `https://api.mailgun.net/v3/${encodeURIComponent(cfg.mailgun_domain)}/messages`;
    return fetch(base, {
      ...options,
      method: 'POST',
      headers: {
        Authorization: `Basic ${toBase64Utf8(`api:${cleanApiKey}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...idempotencyHeader };
  if (cleanApiKey) headers.Authorization = `Bearer ${cleanApiKey}`;
  return fetch(assertSafeMailEndpoint(cfg.api_endpoint), {
    ...options,
    method: 'POST',
    headers,
    body: JSON.stringify({
      from_name: cleanFromName,
      from_email: cleanFromEmail,
      reply_to: cleanReplyTo || cleanFromEmail,
      to: cleanTo,
      subject: cleanSubject,
      html: params.html,
      text: params.text,
      scene: params.scene,
      order_no: params.orderNo || '',
      meta: params.meta || {},
    }),
  });
}
