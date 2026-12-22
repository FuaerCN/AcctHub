import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestD1Database } from '../../tests/integration/helpers/test-d1';
import { siteSettings } from '../db/schema/index';
import type { Env } from '../env';
import { createDb } from './db';
import { dispatchOpsNotification } from './notify';

async function seedNotifySettings(d1: D1Database, webhookUrl: string) {
  const db = createDb(d1);
  const entries = [
    { key: 'notify_events_json', value: JSON.stringify(['new_order']) },
    { key: 'notify_webhook_url', value: webhookUrl },
  ];
  for (const row of entries) {
    await db
      .insert(siteSettings)
      .values(row)
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: row.value },
      });
  }
}

describe('ops notification SSRF and redirect guard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks loopback, link-local, ipv4-mapped ipv6 webhook urls before calling fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    try {
      const env = { DB: d1, APP_ENV: 'test' } as Env;
      for (const unsafeUrl of [
        'http://127.0.0.1:8080/hook',
        'http://169.254.169.254/latest/meta-data',
        'http://[::ffff:127.0.0.1]/hook',
      ]) {
        await seedNotifySettings(d1, unsafeUrl);
        const res = await dispatchOpsNotification(env, 'new_order', '测试通知', ['line1']);
        expect(res.sentWebhook).toBe(false);
        expect(res.errors.length).toBeGreaterThan(0);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it('uses manual redirect and rejects 3xx redirect responses from webhook', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/' } }));

    const { d1, close } = createTestD1Database({ applyMigrations: true });
    try {
      await seedNotifySettings(d1, 'https://hooks.example.com/notify');
      const env = { DB: d1, APP_ENV: 'test' } as Env;
      const res = await dispatchOpsNotification(env, 'new_order', '测试通知', ['line1']);
      expect(res.sentWebhook).toBe(false);
      expect(res.errors).toContain('Webhook 拒绝重定向');
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://hooks.example.com/notify',
        expect.objectContaining({ redirect: 'manual' })
      );
    } finally {
      close();
    }
  });
});
