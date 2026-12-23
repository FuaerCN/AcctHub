import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 98：秒杀倒计时与代理通知后台标签页节流、定价批量写入卸载守卫与 API 调试台跨账号世代隔离', () => {
  it('[W98-1] FlashSaleBanner 接入 visibilitychange 后台暂停与切回前台即时校准，杜绝后台标签页空转重渲染', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/commerce/FlashSaleBanner.tsx'), 'utf8');
    expect(src).toContain('const stopTicker = () => {');
    expect(src).toContain('const startTicker = () => {');
    expect(src).toContain('if (document.hidden) return;');
    expect(src).toContain("document.addEventListener('visibilitychange', handleVisibilityChange);");
    expect(src).toContain("document.removeEventListener('visibilitychange', handleVisibilityChange);");
    expect(src).toContain('setNowMs(initialNow);');
  });

  it('[W98-2] AgentPortalHeader 通知轮播接入后台标签页节流且剪贴板复制回调受 mountedRef 卸载守卫约束', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/agent/AgentPortalHeader.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('mountedRef.current = false;');
    expect(src).toContain("document.addEventListener('visibilitychange', handleVisibilityChange);");
    expect(src).toContain("document.removeEventListener('visibilitychange', handleVisibilityChange);");
    expect(src).toContain('if (!mountedRef.current) return;');
    expect(src).toContain('if (mountedRef.current) setCopiedUrl(false);');
  });

  it('[W98-3] useAgentPricingState 批量改价与上下架切换异步回调均受 mountedRef 卸载守卫保护', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/agent/pricing/useAgentPricingState.ts'),
      'utf8'
    );
    const batchApplyIdx = src.indexOf('const handleBatchApply = async () =>');
    const batchResetIdx = src.indexOf('const handleBatchReset = async () =>');
    const toggleIdx = src.indexOf('const handleToggleListing = useCallback(');
    expect(batchApplyIdx).toBeGreaterThan(-1);
    expect(batchResetIdx).toBeGreaterThan(batchApplyIdx);
    expect(toggleIdx).toBeGreaterThan(batchResetIdx);

    const batchApplyBlock = src.slice(batchApplyIdx, batchResetIdx);
    expect(batchApplyBlock).toContain('if (!mountedRef.current) return;');
    expect(batchApplyBlock).toMatch(/if \(mountedRef\.current\)\s*\{\s*setBatchApplying\(false\);/);

    const toggleBlock = src.slice(toggleIdx);
    expect(toggleBlock).toContain('if (!mountedRef.current) return;');
    expect(toggleBlock).toMatch(/if \(mountedRef\.current\)\s*\{\s*setTogglingProductId\(null\);/);
  });

  it('[W98-4] ApiDocsPage 实时调试与代码片段复制绑定账号世代、单接口序号与卸载守卫，切号时自动清空旧调试响应', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/docs/ApiDocsPage.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const sessionSeqRef = useRef(0);');
    expect(src).toContain('const endpointSeqRef = useRef<Record<string, number>>({});');
    expect(src).toContain('setLiveResults({});');
    expect(src).toContain(
      '!mountedRef.current || sessionSeqRef.current !== sessionSeq || endpointSeqRef.current[ep.id] !== reqSeq'
    );
    expect(src).toContain('if (isStale()) return;');
    expect(src).toContain('if (mountedRef.current) setCopiedId(null);');
  });
});
