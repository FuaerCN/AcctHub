import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 65：前端结账与工作台状态机异步竞态、纯更新器与预览短路加固', () => {
  it('[W65-1] AsyncCashierModal 异步关闭动画绑定 intentNo 与 actionSeq 世代守卫，阻止旧关闭回调误关新支付单', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/AsyncCashierModal.tsx'), 'utf8');
    expect(src).toContain('const closeIntentNo = latestIntentNoRef.current;');
    expect(src).toContain('const closeSeq = actionSeqRef.current;');
    expect(src).toContain(
      'if (latestIntentNoRef.current !== closeIntentNo || actionSeqRef.current !== closeSeq) return;'
    );
    expect(src).toContain('if (actionSeqRef.current === closeSeq) {');
  });

  it('[W65-2] useProductCheckout 规格切换消除 state updater 内副作用并支持 selectGroupBuyMode("join", "") 显式清空团码', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/storefront/useProductCheckout.ts'), 'utf8');
    expect(src).toContain('const selectedSpecIdRef = useRef(selectedSpecId);');
    expect(src).toContain('const prev = selectedSpecIdRef.current;');
    expect(src).toContain('if (resolved === prev) return;');
    expect(src).toContain("if (nextMode === 'join' && code !== undefined) setGroupBuyCode(code);");
    // 确认 setSelectedSpecId 不再包裹副作用 updater
    expect(src).not.toContain('setSelectedSpecId((prev) => {');
  });

  it('[W65-3] useCheckoutPricingPreview 服务端拒券后立即清空预览并短路返回，避免写入过期签名触发多余重渲染', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutPricingPreview.ts'),
      'utf8'
    );
    expect(src).toContain(
      'if (previewRequestPayload.coupon_code && !res.coupon_valid && res.coupon_error) {'
    );
    expect(src).toContain('setServerPreview(null);');
    expect(src).toContain('onInvalidRef.current(res.coupon_error);');
    const invalidIdx = src.indexOf('onInvalidRef.current(res.coupon_error);');
    const setPreviewIdx = src.indexOf('setServerPreview({ signature: reqSig, data: res });');
    expect(invalidIdx).toBeGreaterThan(-1);
    expect(setPreviewIdx).toBeGreaterThan(invalidIdx);
    expect(src.slice(invalidIdx, setPreviewIdx)).toContain('return;');
  });

  it('[W65-4] AdminOrdersTab 人工发货完成清理移出 state updater，且切子页签复用 resetTransientOrderPanels 保护在途发货', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminOrdersTab.tsx'), 'utf8');
    expect(src).toContain('const manualOrderNoRef = useRef<string | null>(manualOrderNo);');
    expect(src).toContain('if (shouldClearCompletedManualTarget(manualOrderNoRef.current, targetOrderNo)) {');
    expect(src).not.toContain('setManualOrderNo((prev) => {');
    expect(src).toMatch(/if \(k !== 'products'\) \{\s*resetTransientOrderPanels\(\);\s*\}/);
  });
});
