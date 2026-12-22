import { and, eq } from 'drizzle-orm';
import { siteSettings } from '../db/schema/index';
import type { Env } from '../env';
import { decryptSecret, encryptSecret, isEncryptedSecret } from './crypto';
import { createDb } from './db';

type SiteCredentialKey = 'cf_saas_api_token' | 'notify_tg_bot_token';

export function sealSiteCredential(env: Env, name: SiteCredentialKey, value: string) {
  return encryptSecret(env, value, name);
}

/** 读取历史明文时原地加密，使用条件更新避免覆盖同时保存的新凭据；并发落败时回查数据库解密返回。 */
export async function readSiteCredential(env: Env, name: SiteCredentialKey, value: string): Promise<string> {
  if (!value) return '';
  if (isEncryptedSecret(value)) return decryptSecret(env, value, name);
  const db = createDb(env.DB);
  const encrypted = await sealSiteCredential(env, name, value.trim());
  const result = await db
    .update(siteSettings)
    .set({ value: encrypted })
    .where(and(eq(siteSettings.key, name), eq(siteSettings.value, value)))
    .returning({ key: siteSettings.key });
  if (result.length > 0) return value.trim();

  // 并发情况下若其他请求已先完成加密或更新，则重新读取最新密文并解密返回
  const [latest] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, name))
    .limit(1);
  if (!latest?.value) return '';
  if (isEncryptedSecret(latest.value)) return decryptSecret(env, latest.value, name);
  return latest.value.trim();
}
