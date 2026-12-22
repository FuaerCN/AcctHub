import type { Env } from '../env';
import { decryptSecret, encryptSecret, isEncryptedSecret } from './crypto';

export const INVENTORY_CREDENTIAL_SCOPE = 'product-card';

export function siteMailApiKeyScope(ownerAgentId: number): string {
  return `site-mail-key:${ownerAgentId}`;
}

export function outboundWebhookSecretScope(ownerAgentId: number): string {
  return `outbound-webhook:${ownerAgentId}`;
}

export function userTotpVaultScope(userId: number): string {
  return `user-totp:${userId}`;
}

/** 识别内置演示种子卡密格式，入库与发货前统一过滤。 */
export function isBuiltInSampleCredential(value: string): boolean {
  return (
    /^(?:vip|member)\.[^\s@]+@accthub\.mail----Pass![^\s]+----2FA:JBSWY3DPEHPK3PXP$/i.test(value) ||
    /^\[(?:上游直采|上游异步出卡) .+]\s+(?:acct|async)_[a-z0-9]+@pro-edge\.ai \| Pass: (?:Edge|Async)#/i.test(
      value
    )
  );
}

/** 识别单行或多行交付凭证中是否夹带内置演示样例卡密，防止逐行拼接绕过整串正则校验。 */
export function containsBuiltInSampleCredential(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isBuiltInSampleCredential(trimmed)) return true;
  return trimmed.split(/\r?\n/).some((line) => {
    const seg = line.trim();
    return Boolean(seg) && isBuiltInSampleCredential(seg);
  });
}

/** 读取升级前的历史原值。已识别的密文始终验证认证标签。 */
export function readStoredCredential(env: Env, value: string, scope: string): Promise<string> {
  return isEncryptedSecret(value) ? decryptSecret(env, value, scope) : Promise.resolve(value);
}

/** 按业务域与所属主体绑定 AES-256-GCM AAD 密封凭据。 */
export function sealScopedVaultCredential(env: Env, scope: string, value: string): Promise<string> {
  return encryptSecret(env, value, scope);
}

/** 按业务域与所属主体校验 AAD 解密，平滑兼容尚未完成密钥轮换的旧版 vault 域密文。 */
export async function readScopedVaultCredential(env: Env, value: string, scope: string): Promise<string> {
  if (!value) return '';
  if (!isEncryptedSecret(value)) return value;
  try {
    return await decryptSecret(env, value, scope);
  } catch (err) {
    if (scope !== 'vault') {
      return decryptSecret(env, value, 'vault');
    }
    throw err;
  }
}

export function sealDeliveryPayload(env: Env, orderNo: string, value: string) {
  return encryptSecret(env, value, `order-delivery:${orderNo}`);
}

export function readDeliveryPayload(env: Env, orderNo: string, value: string) {
  return readStoredCredential(env, value, `order-delivery:${orderNo}`);
}
