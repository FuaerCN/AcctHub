import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestD1Database } from '../../tests/integration/helpers/test-d1';
import { siteSettings } from '../db/schema/index';
import type { Env } from '../env';
import { isEncryptedSecret } from './crypto';
import { createDb } from './db';
import { readSiteCredential } from './site-credential';

describe('site credential lazy migration under concurrency', () => {
  it('returns decrypted plaintext for CAS loser instead of empty string', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    try {
      const db = createDb(d1);
      await db
        .insert(siteSettings)
        .values({ key: 'notify_tg_bot_token', value: 'plain-tg-token-12345' })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: 'plain-tg-token-12345' },
        });

      const env = {
        DB: d1,
        APP_ENV: 'test',
        SESSION_SECRET: 'test-session-secret-for-site-credential',
      } as Env;

      // 并发读取同一历史明文凭据：一方 CAS 加密成功，另一方 CAS 影响 0 行后应回查最新密文并解密返回明文
      const [first, second] = await Promise.all([
        readSiteCredential(env, 'notify_tg_bot_token', 'plain-tg-token-12345'),
        readSiteCredential(env, 'notify_tg_bot_token', 'plain-tg-token-12345'),
      ]);

      expect(first).toBe('plain-tg-token-12345');
      expect(second).toBe('plain-tg-token-12345');

      const [stored] = await db
        .select({ value: siteSettings.value })
        .from(siteSettings)
        .where(eq(siteSettings.key, 'notify_tg_bot_token'))
        .limit(1);
      expect(stored?.value).toBeTruthy();
      expect(isEncryptedSecret(stored?.value ?? '')).toBe(true);
    } finally {
      close();
    }
  });
});
