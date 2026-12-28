import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { decryptVersion, encrypt, keysFor, writeKey } from '../keys/index.ts';
import {
  ai,
  alert,
  email,
  endpoint,
  generate,
  good,
  hook,
  InvalidIntegration,
  mail,
  notify,
  optimize,
  RemoteFailure,
  webhook,
} from './connectors.ts';

type Actor = { tenant: string; buyer: string };
type Kind = 'mail' | 'notify' | 'hook' | 'ai';
type Row = {
  tenant: string;
  id: string;
  seq: number;
  revision: number;
  kind: Kind;
  settings: Record<string, unknown>;
  updated: string;
  sealed: string | null;
  key_version: number | null;
};
const defaults = {
  mail: {
    enabled: false,
    auto_send_order: false,
    auto_send_restock: false,
    provider: 'resend',
    from_name: '',
    from_email: '',
    reply_to: '',
    api_endpoint: '',
    mailgun_domain: '',
    footer_note: '',
    order_email_body_tpl: '',
    order_email_subject_tpl: '',
  },
  ai: {
    provider: 'openai_compatible',
    model: 'gpt-5-mini',
    temperature: 0.7,
    system_prompt: '',
    base_url: 'https://api.openai.com/v1',
  },
  notify: {
    tg_chat_id: '',
    webhook_url: '',
    events: ['new_order', 'new_ticket', 'low_stock', 'withdrawal', 'restock'],
    low_stock_threshold: 3,
  },
  hook: {},
};
const schemas = { mail, ai, notify, hook };
function credential(row?: Row) {
  return row?.sealed && row.key_version
    ? decryptVersion('mail', row.key_version, `integration:${row.tenant}:${row.id}`, row.sealed)
    : '';
}
function publicConfig(kind: Kind, row?: Row) {
  const auth = { has_api_key: !!row?.sealed, api_key_masked: row?.sealed ? '••••••••' : '' };
  const settings = row?.settings ?? defaults[kind];
  if (kind === 'mail') return { ...settings, ...auth, owner_agent_id: 0, updated_at: row?.updated ?? '' };
  if (kind === 'notify')
    return { ...settings, tg_has_token: !!row?.sealed, tg_token_masked: auth.api_key_masked };
  if (kind === 'hook')
    return {
      ...settings,
      id: row?.seq,
      has_secret: !!row?.sealed,
      secret_masked: auth.api_key_masked,
      created_at: row?.updated,
      last_status: null,
      last_triggered_at: null,
      last_error: '',
    };
  return { ...settings, ...auth };
}
async function load(db: Db, tenant: string, kind: Kind, seq?: number) {
  const [row] = await db.execute<Row>(
    sql`SELECT * FROM integration_settings WHERE tenant=${tenant} AND kind=${kind} AND ${seq === undefined ? sql`true` : sql`seq=${seq}`} AND NOT(settings?'deleted')`
  );
  return row;
}
export async function configure(db: Db, actor: Actor, kind: Kind, data: unknown) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connectors:${tenant}:${kind}`},0))`
    );
    const old = kind === 'hook' ? undefined : await load(tx, tenant, kind);
    const params = z.record(z.string(), z.unknown()).parse(data);
    const clear = kind === 'notify' ? 'clear_tg_token' : 'clear_api_key';
    const reset = z.boolean().optional().parse(params[clear]);
    delete params[clear];
    const key = kind === 'notify' ? 'tg_bot_token' : kind === 'hook' ? 'secret' : 'api_key';
    const raw = {
      ...(old?.settings ?? defaults[kind]),
      ...params,
      [key]: reset ? '' : (params[key] ?? credential(old)),
    };
    const parsed = schemas[kind].parse(raw);
    const settings: Record<string, unknown> = { ...parsed };
    const token = z.string().parse(settings[key]);
    delete settings[key];
    if (
      old?.sealed &&
      token &&
      !params[key] &&
      ['provider', 'api_endpoint', 'base_url', 'mailgun_domain'].some((k) => settings[k] !== old.settings[k])
    )
      throw new InvalidIntegration();
    if (kind === 'ai') endpoint(tenant, ai.parse(parsed).base_url, 'ai');
    if (kind === 'mail' && settings.provider === 'custom_webhook')
      endpoint(tenant, mail.parse(parsed).api_endpoint);
    if (kind === 'notify' && settings.webhook_url) endpoint(tenant, notify.parse(parsed).webhook_url);
    if (kind === 'hook') {
      endpoint(tenant, hook.parse(parsed).url);
      const [count] = await tx.execute(
        sql`SELECT count(*)::int AS n FROM integration_settings WHERE tenant=${tenant} AND kind='hook' AND NOT(settings?'deleted')`
      );
      if (Number(count.n) >= 30) throw new InvalidIntegration();
    }
    const id = old?.id ?? randomUUID();
    let sealed: string | null = null,
      version: number | null = null;
    if (token) {
      using keys = keysFor('mail');
      const writer = await writeKey(tx, 'mail', tenant, keys);
      version = writer.version;
      sealed = encrypt(writer.key, `integration:${tenant}:${id}`, token);
    }
    const [saved] =
      await tx.execute<Row>(sql`INSERT INTO integration_settings(id,tenant,buyer,kind,settings,key_version,sealed)
 VALUES(${id},${tenant},${buyer},${kind},${JSON.stringify(settings)}::jsonb,${version},${sealed})
 ON CONFLICT(id) DO UPDATE SET buyer=excluded.buyer,settings=excluded.settings,key_version=excluded.key_version,sealed=excluded.sealed,updated=clock_timestamp(),revision=integration_settings.revision+1
 WHERE integration_settings.tenant=excluded.tenant RETURNING *`);
    return publicConfig(kind, saved);
  });
}
export async function settings(db: Db, actor: Actor, kind: Kind) {
  const { tenant } = actor;
  if (kind === 'hook') {
    const rows = await db.execute<
      Row & { http_status: number | null; last: string | null; status: string | null }
    >(sql`SELECT s.*,d.status,d.http_status,d.created AS last FROM integration_settings s
 LEFT JOIN LATERAL (SELECT created,status,http_status FROM integration_deliveries WHERE tenant=s.tenant AND seq=s.seq ORDER BY id DESC LIMIT 1)d ON true
 WHERE s.tenant=${tenant} AND kind='hook' AND NOT(settings?'deleted') ORDER BY s.seq DESC`);
    return {
      webhooks: rows.map((r) => ({
        ...publicConfig(kind, r),
        last_status: r.http_status,
        last_triggered_at: r.last,
        last_error: r.status === 'failed' ? 'DELIVERY_FAILED' : '',
      })),
    };
  }
  const row = await load(db, tenant, kind);
  const config = publicConfig(kind, row);
  if (kind !== 'mail') return { config };
  const logs = row
    ? await db.execute(
        sql`SELECT id,0 AS owner_agent_id,reference AS order_no,recipient AS to_email,subject,provider,scene,status,CASE WHEN status='failed' THEN 'DELIVERY_FAILED' ELSE '' END AS error_message,created AS created_at FROM integration_deliveries WHERE tenant=${tenant} AND seq=${row.seq} ORDER BY id DESC LIMIT 50`
      )
    : [];
  return { config, logs };
}
export async function remove(db: Db, { tenant, buyer }: Actor, id: number) {
  const rows = await db.execute(
    sql`UPDATE integration_settings SET settings='{"deleted":true}'::jsonb,revision=revision+1,sealed=null,key_version=null,buyer=${buyer},updated=clock_timestamp() WHERE tenant=${tenant} AND seq=${id} AND kind='hook' AND NOT(settings?'deleted') RETURNING seq`
  );
  return !!rows.length;
}
async function deliver(row: Row, id: string, scene: string, ref: string, recipient: string) {
  const { tenant, kind, settings: s } = row;
  const secret = credential(row);
  if (kind === 'mail') {
    const cfg = mail.parse({ ...s, api_key: secret });
    const r = await email(tenant, cfg, id, scene, recipient, ref);
    return { ...r, provider: cfg.provider };
  }
  if (kind === 'hook')
    return {
      status: await webhook(tenant, hook.parse({ ...s, secret }), id, scene, ref),
      provider: kind,
      subject: '',
    };
  const cfg = notify.parse({ ...s, tg_bot_token: secret });
  const result = await alert(tenant, cfg, id, scene, ref);
  const ok =
    (!cfg.tg_bot_token || result.sentTelegram) &&
    (!cfg.webhook_url || result.sentWebhook) &&
    (result.sentTelegram || result.sentWebhook);
  return { ...result, status: ok ? 200 : 502, subject: '', provider: kind };
}
async function attempt(db: Db, row: Row, scene: string, recipient = '', ref = '') {
  const id = randomUUID();
  const r = await deliver(row, id, scene, ref, recipient).catch(() => ({
    status: 0,
    subject: '',
    provider: row.kind,
  }));
  const [entry] = await db.execute<{
    id: number;
  }>(sql`INSERT INTO integration_deliveries(tenant,seq,revision,scene,recipient,reference,subject,provider,status,http_status)
 VALUES(${row.tenant},${row.seq},${row.revision},${scene},${recipient},${ref},${r.subject},${r.provider},${good(r.status) ? 'sent' : 'failed'},${r.status}) RETURNING id`);
  return { ...r, event_id: entry.id };
}
// 交付任务可能晚于退款或撤销。自动发送和补发都重新核对成交人及原始结算单。
async function deliveryRecipient(db: Db, tenant: string, orderId: string) {
  const [purchase] = await db.execute<{ email: string }>(sql`
 SELECT coalesce(r.email,a.email) AS email FROM purchases p JOIN accounts a USING(tenant,buyer)
 LEFT JOIN guest_receipts r ON r.tenant=p.tenant AND r.buyer=p.buyer AND r.request_id=p.request_id AND r.sku=p.sku
 WHERE p.tenant=${tenant} AND p.id=${orderId} AND p.state='claimed'
 AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)`);
  return purchase && !purchase.email.toLowerCase().endsWith('@guest.invalid') ? purchase.email : null;
}
export async function resend(db: Db, { tenant }: Actor, orderId: string) {
  const to = await deliveryRecipient(db, tenant, orderId);
  if (!to) throw new InvalidIntegration();
  const row = await load(db, tenant, 'mail');
  const status = row?.settings.enabled
    ? good((await attempt(db, row, 'resend', to, orderId)).status)
      ? 'sent'
      : 'failed'
    : 'disabled';
  return { ok: true, to, mail_status: status } as const;
}
export async function test(db: Db, actor: Actor, kind: Kind, input: unknown) {
  const { tenant } = actor;
  const id = kind === 'hook' ? z.strictObject({ id: z.int().positive() }).parse(input).id : undefined;
  const row = await load(db, tenant, kind, id);
  if (!row) throw new InvalidIntegration();
  if (kind === 'ai')
    return generate(
      tenant,
      ai.parse({ ...row.settings, api_key: credential(row) }),
      input ? optimize.parse(input) : undefined
    );
  const to = kind === 'mail' ? z.strictObject({ to_email: z.email() }).parse(input).to_email : '';
  const r = await attempt(db, row, 'test', to);
  if (kind === 'hook')
    return { ok: good(r.status), status: r.status, error: good(r.status) ? '' : 'DELIVERY_FAILED' };
  if (kind === 'notify' && 'sentTelegram' in r)
    return { ok: good(r.status), sentTelegram: r.sentTelegram, sentWebhook: r.sentWebhook };
  if (!good(r.status)) throw new RemoteFailure();
  return { ok: true, provider: r.provider };
}
export async function dispatchIntegrations(db: Db) {
  const batch = await db.execute<{
    tenant: string;
    seq: number;
    revision: number;
    id: number;
    attempts: number;
    reference: string;
    scene: string;
    recipient: string;
  }>(sql`WITH pending AS (
 SELECT id FROM integration_deliveries WHERE status IN ('ready','leased') AND due<=clock_timestamp() ORDER BY due,id LIMIT 3 FOR UPDATE SKIP LOCKED)
 UPDATE integration_deliveries d SET attempts=attempts+1,status='leased',due=clock_timestamp()+interval '90 seconds'
 FROM pending WHERE pending.id=d.id RETURNING d.*`);
  for (const task of batch) {
    const { tenant, seq, id, attempts } = task;
    const [row] = await db.execute<Row>(
      sql`SELECT * FROM integration_settings WHERE tenant=${tenant} AND seq=${seq} AND revision=${task.revision}`
    );
    const recipient =
      row?.kind === 'mail' && task.scene === 'order.delivered'
        ? await deliveryRecipient(db, tenant, task.reference)
        : task.recipient;
    const r =
      row && recipient !== null && attempts <= 5
        ? await deliver(row, `${tenant}:${id}`, task.scene, task.reference, recipient).catch(() => null)
        : null;
    const status =
      !row || recipient === null
        ? 'cancelled'
        : r && good(r.status)
          ? 'sent'
          : attempts >= 5
            ? 'failed'
            : 'ready';
    await db.execute(
      sql`UPDATE integration_deliveries SET status=${status},recipient=${recipient ?? task.recipient},due=clock_timestamp()+interval '30 seconds' * ${attempts}::integer,http_status=${r?.status ?? null},subject=${r?.subject ?? ''},provider=${r?.provider ?? ''} WHERE tenant=${tenant} AND id=${id} AND attempts=${attempts} AND status='leased'`
    );
  }
}

export async function riskTest(db: Db, actor: Actor) {
  const [account] = await db.execute<{ email: string }>(
    sql`select email from accounts where tenant=${actor.tenant} and buyer=${actor.buyer} and role='admin' and not suspended`
  );
  if (!account) throw new InvalidIntegration();
  const message = await load(db, actor.tenant, 'mail');
  const channels = await load(db, actor.tenant, 'notify');
  const delivery = message?.settings.enabled ? await attempt(db, message, 'test', account.email) : null;
  const alertResult = channels ? await attempt(db, channels, 'test') : null;
  const count = delivery && good(delivery.status) ? 1 : 0;
  if (count) return { ok: true, event_id: delivery?.event_id, mail_sent_count: count };
  if (alertResult && good(alertResult.status))
    return { ok: true, event_id: alertResult.event_id, mail_sent_count: 0 };
  throw new RemoteFailure();
}
