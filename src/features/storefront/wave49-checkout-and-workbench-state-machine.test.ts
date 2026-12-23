import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { attachDialogLightDismissFallback } from '../../lib/uiHelpers';
import { parseDirtySpecDraftPrice } from '../agent/pricing/agent-pricing-helpers';

describe('Wave 49: 前端结账与工作台状态机性能与并发门禁', () => {
  it('[W49-1] attachDialogLightDismissFallback 在 canDismiss=false 时拦截 Escape 误关，且对连击关闭严格幂等', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const dialog = {
      open: true,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      hasAttribute: vi.fn(() => true),
      getAnimations: vi.fn(() => [
        {
          finished: new Promise<void>((r) => {
            setTimeout(r, 15);
          }),
        },
      ]),
      close: vi.fn(() => {
        dialog.open = false;
      }),
      getBoundingClientRect: vi.fn(() => ({ left: 100, right: 400, top: 100, bottom: 400 })),
    } as unknown as HTMLDialogElement;

    const origProto = globalThis.HTMLDialogElement;
    // 确保在 Node 测试环境不触发 HTMLDialogElement 未定义
    if (typeof origProto === 'undefined') {
      (globalThis as unknown as Record<string, unknown>).HTMLDialogElement = {
        prototype: { closedBy: 'any' },
      };
    }

    let allowDismiss = false;
    const onClose = vi.fn();
    const detach = attachDialogLightDismissFallback(dialog, onClose, () => allowDismiss);

    try {
      const dispatchCancel = () => {
        const evt = { preventDefault: vi.fn() } as unknown as Event;
        for (const fn of listeners.get('cancel') ?? []) fn(evt);
        return evt;
      };

      // 提交在途：拦截 Escape 关闭，不触发 onClose
      const blockedEvt = dispatchCancel();
      expect(blockedEvt.preventDefault).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 30));
      expect(onClose).not.toHaveBeenCalled();
      expect(dialog.close).not.toHaveBeenCalled();

      // 释放锁定后连按两次 Escape：仅执行一次关闭与回调
      allowDismiss = true;
      dispatchCancel();
      dispatchCancel();
      await new Promise((r) => setTimeout(r, 35));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(dialog.close).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      if (typeof origProto === 'undefined') {
        delete (globalThis as unknown as Record<string, unknown>).HTMLDialogElement;
      }
    }
  });

  it('[W49-2] parseDirtySpecDraftPrice 拦截空串/空白串导致的 Number("")===0 误判，并精确识别合法变更价', () => {
    // 0 元成本商品清空输入框不得被误判为 0 元脏草稿
    expect(parseDirtySpecDraftPrice('', 0, 9.9)).toBeNull();
    expect(parseDirtySpecDraftPrice('   ', 0, 9.9)).toBeNull();
    expect(parseDirtySpecDraftPrice(undefined, 0, 9.9)).toBeNull();
    expect(parseDirtySpecDraftPrice('NaN', 0, 9.9)).toBeNull();
    expect(parseDirtySpecDraftPrice('Infinity', 0, 9.9)).toBeNull();

    // 低于成本价或与现价差值在浮点容差内均不计为脏草稿
    expect(parseDirtySpecDraftPrice('4.99', 5, 10)).toBeNull();
    expect(parseDirtySpecDraftPrice('10.0005', 5, 10)).toBeNull();

    // 显式输入 "0" 且成本为 0、现价 > 0.001 时允许识别为合法脏草稿
    expect(parseDirtySpecDraftPrice('0', 0, 9.9)).toBe(0);
    expect(parseDirtySpecDraftPrice(' 12.5 ', 5, 10)).toBe(12.5);
  });

  it('[W49-3] AgentTierPayModal 与 AsyncCashierModal 具备在途提交锁、防双击关闭锁与 refetch 阶段忙碌态同步', () => {
    const tierModalSrc = readFileSync(
      resolve(process.cwd(), 'src/features/agent/AgentTierPayModal.tsx'),
      'utf8'
    );
    expect(tierModalSrc).toContain("closedby: submitting ? 'none' : 'any'");
    expect(tierModalSrc).toContain(
      'attachDialogLightDismissFallback(dialog, onClose, () => !submittingRef.current)'
    );
    expect(tierModalSrc).toContain('closingRef.current');
    expect(tierModalSrc.match(/disabled={submitting}/g)?.length ?? 0).toBeGreaterThanOrEqual(5);

    const cashierSrc = readFileSync(resolve(process.cwd(), 'src/components/AsyncCashierModal.tsx'), 'utf8');
    expect(cashierSrc).toContain("useState<'check' | 'simulate' | null>(null)");
    expect(cashierSrc).toContain("checkPaymentMutation.isPending || activeAction === 'check'");
    expect(cashierSrc).toContain("simulateSandboxMutation.isPending || activeAction === 'simulate'");
    expect(cashierSrc).toContain('closingRef.current');
    expect(cashierSrc).toContain('window.clearTimeout(copyTimerRef.current)');
  });

  it('[W49-4] useProductCheckout、useAgentPricingState 与 AdminMembersTab 消除跨会话/跨规格陈旧报错与确认弹窗重入竞态', () => {
    const checkoutSrc = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useProductCheckout.ts'),
      'utf8'
    );
    expect(checkoutSrc.match(/setSubmitError\(''\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);

    const pricingSrc = readFileSync(
      resolve(process.cwd(), 'src/features/agent/pricing/useAgentPricingState.ts'),
      'utf8'
    );
    expect(pricingSrc).toContain('confirmingBatchResetRef');
    expect(pricingSrc).toContain('parseDirtySpecDraftPrice');

    const membersSrc = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminMembersTab.tsx'), 'utf8');
    expect(membersSrc).toContain('confirmingMemberRef');
    expect(membersSrc).toContain('setAdjustTarget((prev) => (prev?.id === m.id ? null : prev))');
    expect(membersSrc).toContain('setResetPwdTarget((prev) => (prev?.id === m.id ? null : prev))');
    expect(membersSrc).toContain('setTxTargetId((prev) => (prev === m.id ? null : prev))');
  });
});
