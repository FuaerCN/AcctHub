import { sandboxGatewayQuerySchema, simulatePayInputSchema } from '@shared/index';
import { type Context, Hono } from 'hono';
import { html } from 'hono/html';
import { type AppBindings, isSandboxEnabled } from '../../env';
import { EDGE_CACHE_SKIP_INVALIDATION_HEADER } from '../../infra/security';
import { parseJsonBody, parseQueryParams } from '../../middleware/validate.middleware';
import {
  checkPaymentIntentNow,
  getPaymentIntentStatus,
  processAlipayWebhook,
  processEpayWebhook,
  processStripeWebhook,
  simulateSandboxPayment,
} from './payment.service';

export const paymentRoutes = new Hono<AppBindings>();

paymentRoutes.get('/intents/:intentNo', async (c) => {
  c.header('Cache-Control', 'no-store');
  const intentNo = c.req.param('intentNo').trim();
  const result = await getPaymentIntentStatus(c.env, c.req.raw, c.get('tenant'), intentNo);
  return c.json(result);
});

paymentRoutes.post('/intents/:intentNo/check', async (c) => {
  c.header('Cache-Control', 'no-store');
  const intentNo = c.req.param('intentNo').trim();
  const { catalogChanged: _catalogChanged, ...payload } = await checkPaymentIntentNow(
    c.env,
    c.req.raw,
    c.get('tenant'),
    intentNo
  );
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(payload);
});

const MAX_PAYMENT_WEBHOOK_BODY_BYTES = 64 * 1024;

function exceedsWebhookBodyCap(c: Context<AppBindings>, rawText?: string): boolean {
  const declared = Number(c.req.header('content-length') || '0');
  if (Number.isFinite(declared) && declared > MAX_PAYMENT_WEBHOOK_BODY_BYTES) return true;
  if (
    rawText !== undefined &&
    new TextEncoder().encode(rawText).byteLength > MAX_PAYMENT_WEBHOOK_BODY_BYTES
  ) {
    return true;
  }
  return false;
}

/** 解析 URLSearchParams 并严格拒绝重复参数名（阻断 HTTP 参数污染 HPP 覆盖攻击） */
function collectUniqueParams(
  entries: Iterable<[string, string]>
): { ok: true; params: Record<string, string> } | { ok: false; duplicateKey: string } {
  const params: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (Object.hasOwn(params, k)) {
      return { ok: false, duplicateKey: k };
    }
    params[k] = v;
  }
  return { ok: true, params };
}

async function handleEpayWebhook(c: Context<AppBindings>) {
  const url = new URL(c.req.url);
  let params: Record<string, string> = {};

  if (c.req.method === 'POST') {
    if (exceedsWebhookBodyCap(c)) return c.text('fail: payload too large', 413);
    const rawText = await c.req.text().catch(() => '');
    if (exceedsWebhookBodyCap(c, rawText)) return c.text('fail: payload too large', 413);

    if (rawText.trim()) {
      const ct = (c.req.header('Content-Type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        let parsedJson: unknown = null;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          return c.text('fail: invalid json payload', 400);
        }
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          return c.text('fail: invalid json object', 400);
        }
        for (const [k, v] of Object.entries(parsedJson as Record<string, unknown>)) {
          if (v === undefined || v === null) continue;
          if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
            return c.text(`fail: non-primitive parameter ${k}`, 400);
          }
          params[k] = String(v);
        }
      } else {
        const collected = collectUniqueParams(new URLSearchParams(rawText).entries());
        if (!collected.ok) return c.text(`fail: duplicate parameter ${collected.duplicateKey}`, 400);
        params = collected.params;
      }
    } else {
      const collected = collectUniqueParams(url.searchParams.entries());
      if (!collected.ok) return c.text(`fail: duplicate parameter ${collected.duplicateKey}`, 400);
      params = collected.params;
    }
  } else {
    const collected = collectUniqueParams(url.searchParams.entries());
    if (!collected.ok) return c.text(`fail: duplicate parameter ${collected.duplicateKey}`, 400);
    params = collected.params;
  }

  const res = await processEpayWebhook(c.env, params, url.origin, c.get('tenant'));
  if (!res.ok) return c.text(`fail: ${res.reason || 'invalid signature'}`, 400);
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.text('success', 200);
}

paymentRoutes.get('/webhook/epay', handleEpayWebhook);
paymentRoutes.post('/webhook/epay', handleEpayWebhook);

paymentRoutes.post('/webhook/stripe', async (c) => {
  if (exceedsWebhookBodyCap(c)) return c.json({ error: 'Stripe webhook payload exceeds 64KB limit' }, 413);
  const rawBody = await c.req.text();
  if (exceedsWebhookBodyCap(c, rawBody)) {
    return c.json({ error: 'Stripe webhook payload exceeds 64KB limit' }, 413);
  }
  const sigHeader = c.req.header('Stripe-Signature') || c.req.header('stripe-signature') || '';
  const result = await processStripeWebhook(
    c.env,
    rawBody,
    sigHeader,
    new URL(c.req.url).origin,
    c.get('tenant')
  );
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(result);
});

paymentRoutes.post('/webhook/alipay', async (c) => {
  if (exceedsWebhookBodyCap(c)) return c.text('failure', 413);
  const formText = await c.req.text().catch(() => '');
  if (exceedsWebhookBodyCap(c, formText)) return c.text('failure', 413);
  const collected = collectUniqueParams(new URLSearchParams(formText).entries());
  if (!collected.ok) return c.text('failure', 400);
  const res = await processAlipayWebhook(c.env, collected.params, new URL(c.req.url).origin, c.get('tenant'));
  if (!res.ok) return c.text('failure', 400);
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.text('success', 200);
});

if (typeof __ACCTHUB_SANDBOX__ !== 'undefined' && __ACCTHUB_SANDBOX__) {
  paymentRoutes.post('/sandbox/simulate-pay', async (c) => {
    if (!isSandboxEnabled(c.env)) return c.notFound();
    const input = await parseJsonBody(c, simulatePayInputSchema);
    const res = await simulateSandboxPayment(c.env, input.intent_no, new URL(c.req.url).origin);
    c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
    return c.json(res);
  });

  paymentRoutes.get('/sandbox/mock-gateway', async (c) => {
    if (!isSandboxEnabled(c.env)) return c.notFound();
    const { intent: intentNo, provider } = parseQueryParams(c, sandboxGatewayQuerySchema);
    c.header('Cache-Control', 'no-store');
    return c.html(
      html`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>AcctHub 沙盒模拟收银台</title></head>
    <body style="font-family:system-ui;max-width:480px;margin:64px auto;padding:24px;border:1px solid #e5e5e5;border-radius:16px">
      <h2>AcctHub 本地沙盒收银台 (${provider.toUpperCase()})</h2>
      <p>支付单号：<code id="intentNo">${intentNo}</code></p>
      <p style="color:#666;font-size:14px">此页面仅在开发/测试沙盒环境可用，点击下方按钮将触发真实异步回调履约引擎。</p>
      <button id="payBtn" style="padding:10px 20px;border-radius:10px;border:0;background:#D97757;color:#fff;cursor:pointer;font-size:15px">模拟付款成功并回调</button>
      <pre id="out" style="margin-top:16px;background:#f7f7f7;padding:12px;border-radius:8px;font-size:12px"></pre>
      <script>
        document.getElementById('payBtn').onclick = async () => {
          const r = await fetch('/api/payments/sandbox/simulate-pay', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent_no: document.getElementById('intentNo').textContent })
          });
          document.getElementById('out').textContent = await r.text();
        };
      </script>
    </body></html>`
    );
  });
}
