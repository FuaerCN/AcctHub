import { AlipaySdk } from 'alipay-sdk';
import { z } from 'zod';
import { type Merchant, UnknownPayment } from './index.ts';

const https = z
  .string()
  .refine((value) => URL.canParse(value) && value.startsWith('https://') && new URL(value).origin === value);
const settings = z.strictObject({
  tenant: z.uuid().toLowerCase(),
  platform: z.uuid().toLowerCase().optional(),
  merchant: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  active: z.boolean().default(true),
  store: https,
  privateKey: z.string().trim().min(1),
  publicKey: z.string().trim().min(1),
  app: z.string().regex(/^\d{16}$/),
  seller: z.string().regex(/^\d{16}$/),
});

export function merchants(env: NodeJS.ProcessEnv = process.env): Merchant[] {
  try {
    const entries = z.array(settings).parse(JSON.parse(env.ALIPAY_MERCHANTS || '[]'));
    const ids = new Set<string>(),
      tenants = new Set<string>(),
      accounts = new Set<string>();
    return entries.map((entry) => {
      const target = `${entry.tenant}:${entry.platform ?? 'direct'}`;
      const account = `${entry.app}/${entry.seller}`;
      if (ids.has(entry.merchant) || accounts.has(account) || (entry.active && tenants.has(target)))
        throw new Error();
      ids.add(entry.merchant);
      accounts.add(account);
      if (entry.active) tenants.add(target);
      return build(entry);
    });
  } catch {
    throw new Error('ALIPAY_MERCHANTS 商户配置无效或重复');
  }
}
function build({
  tenant,
  platform,
  merchant,
  active,
  app,
  seller,
  privateKey: key,
  publicKey,
  store: origin,
}: z.infer<typeof settings>): Merchant {
  const sdk = new AlipaySdk({
    appId: app,
    privateKey: key.replaceAll('\\n', '\n'),
    keyType: 'PKCS8',
    alipayPublicKey: publicKey.replaceAll('\\n', '\n'),
    signType: 'RSA2',
    timeout: 9000,
  });
  return {
    tenant,
    platform,
    merchant,
    active,
    app,
    seller,
    origin,
    async call(method, body) {
      try {
        const response = await sdk.curl<unknown>('POST', `/v3/alipay/trade/${method}`, { body });
        return response.data;
      } catch {
        throw new UnknownPayment();
      }
    },
    verify(params) {
      try {
        return sdk.checkNotifySignV2(params);
      } catch {
        return false;
      }
    },
  };
}
