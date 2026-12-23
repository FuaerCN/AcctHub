import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAgentTierSlugReady } from '../agent/AgentTierPayModal';
import { buildCheckoutPreviewSignature } from './useCheckoutPricingPreview';

describe('Wave 122：前端结账试算缓存签名防串价、代理二级域名校验绑定与定价工作台卸载守卫', () => {
  it('[W122-1] buildCheckoutPreviewSignature 在实时单价、折前总额、租户与代理折扣变更时必然翻转签名，阻断 15s 陈旧试算缓存复用', () => {
    const base = {
      payload: {
        product_id: 101,
        spec_id: 'default',
        quantity: 2,
        coupon_code: 'SAVE10',
        use_promo_balance: true,
      },
      userId: 7,
      promoBalance: 20,
      preCouponTotal: 100,
      unitPrice: 50,
      tenantAgentId: 3,
      agentDiscountRate: 0.9,
    };

    const sigBase = buildCheckoutPreviewSignature(base);
    const sigAfterFlashEnd = buildCheckoutPreviewSignature({
      ...base,
      unitPrice: 60,
      preCouponTotal: 120,
    });
    const sigAfterTenantSwitch = buildCheckoutPreviewSignature({
      ...base,
      tenantAgentId: 8,
    });
    const sigAfterTierChange = buildCheckoutPreviewSignature({
      ...base,
      agentDiscountRate: 0.85,
    });

    expect(sigAfterFlashEnd).not.toBe(sigBase);
    expect(sigAfterTenantSwitch).not.toBe(sigBase);
    expect(sigAfterTierChange).not.toBe(sigBase);

    const src = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutPricingPreview.ts'),
      'utf8'
    );
    expect(src).toContain('buildCheckoutPreviewSignature({');
    expect(src).toContain('void tenantAgentId;');
    expect(src).toContain('[product.id, user?.id, tenantAgentId]');
  });

  it('[W122-2] AgentTierPayModal 强制将 available 状态与 checkedSlug 精确绑定，编辑新前缀在防抖查重完成前绝不放行提交', () => {
    expect(isAgentTierSlugReady(true, '', { state: 'idle', checkedSlug: '' })).toBe(true);
    expect(isAgentTierSlugReady(false, 'myshop', { state: 'available', checkedSlug: 'myshop' })).toBe(true);
    expect(isAgentTierSlugReady(false, ' MyShop ', { state: 'available', checkedSlug: 'myshop' })).toBe(true);
    // 已校验通过旧前缀 myshop，用户改为 myshop2 时即使旧 state 仍为 available 也必须拦截
    expect(isAgentTierSlugReady(false, 'myshop2', { state: 'available', checkedSlug: 'myshop' })).toBe(false);
    expect(isAgentTierSlugReady(false, 'myshop', { state: 'checking', checkedSlug: 'myshop' })).toBe(false);
    expect(isAgentTierSlugReady(false, '', { state: 'available', checkedSlug: '' })).toBe(false);

    const src = readFileSync(resolve(process.cwd(), 'src/features/agent/AgentTierPayModal.tsx'), 'utf8');
    expect(src).toContain('const slugReady = isAgentTierSlugReady(isUpgrade, desiredSlug, slugCheck);');
    expect(src).toContain("slugCheck.state === 'available' &&");
    expect(src).toContain('slugCheck.checkedSlug === desiredSlug.trim().toLowerCase()');
  });

  it('[W122-3] useAgentPricingState 补齐单规格保存、单规格重置、单品/全量脏草稿批量保存的 mountedRef 卸载守卫，同时确保写锁在 finally 恒定释放', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/agent/pricing/useAgentPricingState.ts'),
      'utf8'
    );
    expect(src).toContain('if (mountedRef.current) showToast(ap.statePriceSavedToast);');
    expect(src).toContain(
      'if (mountedRef.current) setError(err instanceof Error ? err.message : ap.statePriceSaveErr);'
    );
    expect(src).toContain('if (mountedRef.current) setSavingKey(null);');
    expect(src).toContain('if (mountedRef.current) showToast(ap.stateResetSingleToast);');
    expect(src).toContain(
      'if (mountedRef.current) setError(err instanceof Error ? err.message : ap.stateResetErr);'
    );
    expect(src).toContain(
      'showToast(fmt(ap.stateBatchProdSavedToast, { title: p.title, count: savedCount }));'
    );
    expect(src).toContain('if (mountedRef.current) setSavingProductId(null);');
    expect(src).toContain(
      'if (mountedRef.current) showToast(fmt(ap.stateSaveAllToast, { count: savedCount }));'
    );
    expect(src).toContain('if (mountedRef.current) setSavingAllDirty(false);');
  });
});
