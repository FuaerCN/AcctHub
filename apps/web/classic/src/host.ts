import type { ComponentType } from 'react';
import type { Method, Receipt, RechargeInput } from './api/recharge.api';
import type { BootstrapPayload, PaymentIntentInfo } from './types';

// 仅由受信构建入口安装。订单、支付金额、角色与交付结果始终由服务端判定。
export interface HostedCheckout {
  methods: BootstrapPayload['payment_methods'];
  collectorMethods?: readonly string[];
  protocol?(name: string): string;
  channel(name: string): string;
  prepare(id: string, method: string | undefined, title: string): void;
  Cashier: ComponentType<{
    intent: PaymentIntentInfo;
    token?: string;
    close: () => void;
    refresh: () => Promise<unknown>;
  }>;
}
interface StorefrontHost {
  Banner?: ComponentType<{ lang: string; session: string; exit: () => void }>;
  Login?: ComponentType<{ signIn: (authenticate: () => Promise<string>) => void }>;
  orderCode?: (request: { slug: string; email: string; lang: string }) => Promise<string>;
  branchSession?: (token: string) => Promise<{ token: string; slug: string }>;
  checkout?: HostedCheckout;
  topup?: {
    amount: number;
    history: (
      token: string,
      signal?: AbortSignal
    ) => Promise<{ methods: Method[]; items: Receipt[]; unavailable: string[] }>;
    submit: (token: string, input: RechargeInput) => Promise<Receipt>;
  };
}
export let host: Readonly<StorefrontHost> = {};
export function installHost(options: StorefrontHost) {
  if (Object.isFrozen(host)) throw new Error('CONFLICT');
  host = Object.freeze(options);
}
