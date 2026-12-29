import { merchants } from '../../packages/alipay/gateway.ts';
import { gateways as epayGateways } from '../../packages/epay/index.ts';
import { gateways as stripeGateways } from '../../packages/payments/index.ts';
import { networks } from '../../packages/usdt/index.ts';

// 仅保留已启用的租户与协议，不在每次公开目录请求时解析渠道密钥。
export function createCheckoutMethods() {
  const stripes = new Set(stripeGateways().map((g) => g.tenant));
  const alipay = new Set(
    merchants()
      .filter((g) => g.active && !g.platform)
      .map((g) => g.tenant)
  );
  const epay = new Set(
    epayGateways()
      .filter((g) => g.active && !g.platform)
      .map((g) => g.tenant)
  );
  const chains = networks().map((n) => `usdt_${n.network.toLowerCase()}`);
  return (tenant: string, role = 'member') => [
    ...(stripes.has(tenant) ? ['stripe'] : []),
    ...(alipay.has(tenant) ? ['alipay'] : []),
    ...(epay.has(tenant) ? ['epay_alipay', 'epay_wxpay'] : []),
    ...(role === 'admin' ? [] : chains),
  ];
}
