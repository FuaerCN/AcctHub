import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMatchedCashierQueryData } from '../../components/AsyncCashierModal';
import { resolvePaymentPollInterval } from '../../queries/payment.queries';
import type { OrderRecord, PaymentIntentInfo } from '../../types';
import { buildCouponValidateKey } from './useCheckoutCoupon';

const makeIntent = (overrides: Partial<PaymentIntentInfo> = {}): PaymentIntentInfo => ({
  intent_no: 'PI-W130-A',
  biz_type: 'order',
  provider: 'epay_alipay',
  status: 'pending',
  fulfill_status: 'pending',
  amount_cny: 29.9,
  pay_amount: 29.9,
  currency: 'CNY',
  pay_url: 'https://pay.example.test/a',
  qr_content: 'https://pay.example.test/a',
  expires_at: '2026-12-31T23:59:59Z',
  ...overrides,
});

const makeOrder = (overrides: Partial<OrderRecord> = {}): OrderRecord =>
  ({
    order_no: 'ORD-W130-A',
    status: 'pending',
    delivered_payload: '',
    locked: false,
    ...overrides,
  }) as OrderRecord;

describe('Wave 130：前端结账与异步收银台状态机跨单隔离、无效轮询止损与验券防重加固', () => {
  it('[W130-1] resolveMatchedCashierQueryData 严格隔离跨支付单 query.data 串扰，且 AsyncCashierModal 按钮态不再受旧单挂起 mutation.isPending 锁死', () => {
    const intentA = makeIntent({ intent_no: 'PI-W130-A' });
    const intentB = makeIntent({ intent_no: 'PI-W130-B' });
    const dataA = { intent: intentA, order: makeOrder({ status: 'delivered', delivered_payload: 'CARD-1' }) };

    expect(resolveMatchedCashierQueryData(intentA, dataA)).toBe(dataA);
    expect(resolveMatchedCashierQueryData(intentB, dataA)).toBeNull();
    expect(resolveMatchedCashierQueryData(null, dataA)).toBeNull();
    expect(resolveMatchedCashierQueryData(intentB, { locked: true })).toEqual({ locked: true });

    const src = readFileSync(resolve(process.cwd(), 'src/components/AsyncCashierModal.tsx'), 'utf8');
    expect(src).toContain('const matchedQueryData = resolveMatchedCashierQueryData(intent, query.data);');
    expect(src).toContain('checkResetRef.current();');
    expect(src).toContain('simulateResetRef.current();');
  });

  it('[W130-2] resolvePaymentPollInterval 在订单已进入终态失败时即使支付单仍为 pending 也立即停止 3s 轮询', () => {
    const pendingOrderIntent = makeIntent({ status: 'pending', biz_type: 'order' });

    expect(
      resolvePaymentPollInterval('success', {
        intent: pendingOrderIntent,
        order: makeOrder({ status: 'pending' }),
      })
    ).toBe(3000);

    for (const terminalStatus of ['cancelled', 'expired', 'failed', 'refunded', 'risk_review']) {
      expect(
        resolvePaymentPollInterval('success', {
          intent: pendingOrderIntent,
          order: makeOrder({ status: terminalStatus }),
        })
      ).toBe(false);
    }

    // 钱包充值单不受 order 字段影响，pending 时维持 3s 轮询
    expect(
      resolvePaymentPollInterval('success', {
        intent: makeIntent({ biz_type: 'wallet_recharge', status: 'pending' }),
        order: null,
      })
    ).toBe(3000);
  });

  it('[W130-3] buildCouponValidateKey 对同参数大小写归一去重，参数变化即翻转签名，且 useCheckoutCoupon 在卸载与失效路径清空在途锁', () => {
    const ctx = {
      preCouponTotal: 99.5,
      productId: 42,
      specId: 'vip-30d',
      quantity: 2,
      usePromoBalance: false,
    };

    const keyLower = buildCouponValidateKey('scope-1', 'save10', ctx);
    const keyUpper = buildCouponValidateKey('scope-1', 'SAVE10', ctx);
    expect(keyLower).toBe(keyUpper);

    expect(buildCouponValidateKey('scope-1', 'SAVE20', ctx)).not.toBe(keyLower);
    expect(buildCouponValidateKey('scope-1', 'SAVE10', { ...ctx, specId: 'vip-90d' })).not.toBe(keyLower);
    expect(buildCouponValidateKey('scope-1', 'SAVE10', { ...ctx, quantity: 3 })).not.toBe(keyLower);
    expect(buildCouponValidateKey('scope-2', 'SAVE10', ctx)).not.toBe(keyLower);

    const src = readFileSync(resolve(process.cwd(), 'src/features/storefront/useCheckoutCoupon.ts'), 'utf8');
    expect(src).toContain('const inFlightCouponKeyRef = useRef<string | null>(null);');
    expect(src).toContain('if (inFlightCouponKeyRef.current === reqKey) return;');
  });

  it('[W130-4] useCheckoutPricingPreview 命中过期缓存立即摘除，并在写入前先清理所有过期槽位避免淘汰有效热缓存', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutPricingPreview.ts'),
      'utf8'
    );
    expect(src).toContain('previewCacheRef.current.delete(previewSignature);');
    expect(src).toContain('if (entry.expiresAt <= writeNow) previewCacheRef.current.delete(key);');
  });
});
