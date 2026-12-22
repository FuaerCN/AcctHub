import { type Env, isSandboxEnabled } from '../../env';
import { safeJsonParse } from '../../infra/http';
import type { PaymentIntentRow } from './payment.repo';

export const SIMULATED_TRADE_PREFIXES = ['SBX-MOCK-', 'EPAY-SBX-', 'ALIPAY-SBX-', 'cs_test_'] as const;

export function isSimulatedTrade(tradeNo: string) {
  return SIMULATED_TRADE_PREFIXES.some((prefix) => tradeNo.startsWith(prefix));
}

export function isInternalSandboxIntent(intent: PaymentIntentRow) {
  const payload = safeJsonParse<Record<string, unknown> | null>(intent.payload_json, null);
  return payload?.sandbox_simulated === true;
}

export function mayFulfillPayment(env: Env, intent: PaymentIntentRow) {
  if (isSandboxEnabled(env)) return true;
  const payload = safeJsonParse<Record<string, unknown> | null>(intent.payload_json, null);
  return (
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    (payload.sandbox_simulated === undefined || payload.sandbox_simulated === false) &&
    !isSimulatedTrade(intent.provider_trade_no)
  );
}
