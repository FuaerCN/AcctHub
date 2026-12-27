import { AlipaySdk } from 'alipay-sdk';
import { type Merchant, UnknownPayment } from './index.ts';

export function merchant(env: NodeJS.ProcessEnv = process.env): Merchant | undefined {
  const {
    ALIPAY_APP_ID: app,
    ALIPAY_SELLER_ID: seller,
    ALIPAY_PRIVATE_KEY: key,
    ALIPAY_PUBLIC_KEY: publicKey,
    STORE_ORIGIN: origin,
  } = env;
  if (
    !app ||
    !/^\d{16}$/.test(app) ||
    !seller ||
    !/^\d{16}$/.test(seller) ||
    !key?.trim() ||
    !publicKey?.trim() ||
    !origin ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !origin.startsWith('https://')
  )
    return;
  const sdk = new AlipaySdk({
    appId: app,
    privateKey: key.replaceAll('\\n', '\n'),
    keyType: 'PKCS8',
    alipayPublicKey: publicKey.replaceAll('\\n', '\n'),
    signType: 'RSA2',
    timeout: 9000,
  });
  return {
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
