import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentPricingProductRow } from '../../api/agent.api';
import { reconcilePricingDrafts, stageForceSyncKeys } from '../agent/pricing/agent-pricing-helpers';

describe('Wave 73：前端结账与工作台状态机卸载隔离、纯更新器与关闭并发互斥加固', () => {
  it('[W73-1] AsyncCashierModal 关闭递增世代拦截在途查单/沙盒支付，且剪贴板与卸载清理均受世代守卫', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/AsyncCashierModal.tsx'), 'utf8');
    // handleClose 必须先递增 actionSeqRef 吊销在途查单/模拟请求，再捕获 closeSeq
    const closeBlock = src.slice(
      src.indexOf('const handleClose = () => {'),
      src.indexOf('if (!liveIntent) {')
    );
    expect(closeBlock).toContain('actionSeqRef.current += 1;');
    expect(closeBlock).toContain('actionBusyRef.current = false;');
    expect(closeBlock.indexOf('actionSeqRef.current += 1;')).toBeLessThan(
      closeBlock.indexOf('const closeSeq = actionSeqRef.current;')
    );
    // 手动查单与沙盒模拟均须拒绝在关闭动画期间重入
    expect(src).toContain('if (actionBusyRef.current || closingRef.current) return;');
    // 剪贴板异步回调绑定 intentNo 与 actionSeq 世代守卫
    expect(src).toContain('const copyIntentNo = latestIntentNoRef.current;');
    expect(src).toContain('const copySeq = actionSeqRef.current;');
    expect(src).toContain(
      'if (latestIntentNoRef.current !== copyIntentNo || actionSeqRef.current !== copySeq) return;'
    );
  });

  it('[W73-2] 结账主状态机及优惠券/补货子状态机在卸载时原子吊销在途序号，且消除 setContactEmail updater 副作用', () => {
    const checkoutSrc = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useProductCheckout.ts'),
      'utf8'
    );
    const couponSrc = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutCoupon.ts'),
      'utf8'
    );
    const restockSrc = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutRestock.ts'),
      'utf8'
    );

    expect(checkoutSrc).toContain('const contactEmailRef = useRef(contactEmail);');
    expect(checkoutSrc).not.toContain('setContactEmail((prev) => {');
    expect(checkoutSrc).toContain('checkoutSeqRef.current += 1;');
    expect(checkoutSrc).toContain('checkoutBusy.current = false;');
    expect(couponSrc).toContain('couponReqSeqRef.current += 1;');
    expect(restockSrc).toContain('restockSeqRef.current += 1;');
    expect(restockSrc).toContain('restockBusyRef.current = false;');
  });

  it('[W73-3] useAgentPricingState 将 reconcilePricingDrafts 移出 setDrafts updater 避免 StrictMode 吞噬 forceSyncKeys，并保护卸载后批量重置', () => {
    const pricingSrc = readFileSync(
      resolve(process.cwd(), 'src/features/agent/pricing/useAgentPricingState.ts'),
      'utf8'
    );
    expect(pricingSrc).not.toMatch(/setDrafts\(\(prev\) =>\s*reconcilePricingDrafts\(/);
    expect(pricingSrc).toContain('const nextDrafts = reconcilePricingDrafts(');
    expect(pricingSrc).toContain('if (!mountedRef.current) return;');

    // 验证单次外部调和正确消费 forceSyncKeys 并同步服务端新价（不会因 updater 二次重放丢弃强同步）
    const item: AgentPricingProductRow = {
      product_id: 10,
      title: 'Test Product',
      original_title: 'Test Product',
      subtitle: '',
      original_subtitle: '',
      is_listed: true,
      has_content_override: false,
      override: null,
      original_detail_markdown: '',
      original_risk_notice: '',
      specs: [
        {
          spec_id: 'default',
          spec_name: 'Default',
          main_price: 15,
          cost_price: 10,
          default_sell_price: 15,
          custom_price: 20,
          effective_sell_price: 20,
          estimated_profit: 10,
        },
      ],
    };
    const lastServer: Record<string, string> = { '10:default': '18' };
    const forceKeys = new Set<string>();
    stageForceSyncKeys(forceKeys, ['10:default']);
    const reconciled = reconcilePricingDrafts({ '10:default': '19.5' }, lastServer, forceKeys, [item]);
    expect(reconciled['10:default']).toBe('20');
    expect(lastServer['10:default']).toBe('20');
    expect(forceKeys.size).toBe(0);
  });

  it('[W73-4] AdminMembersTab 在 openConfirm 与删除/改态异步返回后校验 mountedRef，阻断卸载后误删或幽灵写状态', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminMembersTab.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const showToastRef = useRef(showToast);');
    expect(src).toContain('if (!ok || !mountedRef.current || busyMemberRef.current) return;');
  });
});
