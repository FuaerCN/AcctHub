import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveConfirmedBatchResetScope } from '../agent/pricing/agent-pricing-helpers';

describe('Wave 57: 前端工作台批量确认收敛、跨会话支付隔离与同步防连击状态机门禁', () => {
  it('[W57-1] resolveConfirmedBatchResetScope 严禁将已确认的 targets 静默扩大为全量重置，且对存活 SKU 精确求交集', () => {
    const confirmedTargets = {
      targets: [
        { product_id: 10, spec_id: 'm1' },
        { product_id: 10, spec_id: 'm3' },
      ],
    };

    // 后台刷新导致已选 SKU 全部消失：必须返回 null 中止，不得退化为 scope:all 误重置全店
    expect(resolveConfirmedBatchResetScope(confirmedTargets, ['20:m1', '30:m1'])).toBeNull();

    // 仅部分 SKU 存活：仅重置交集，且 affectedKeys 严格对齐
    expect(resolveConfirmedBatchResetScope(confirmedTargets, ['10:m3', '20:m1'])).toEqual({
      scope: { targets: [{ product_id: 10, spec_id: 'm3' }] },
      affectedKeys: ['10:m3'],
    });

    // 显式确认全量重置：按最新存活 SKU 全量执行；若全店为空则返回 null
    expect(resolveConfirmedBatchResetScope({ scope: 'all' }, ['10:m1', '20:m1'])).toEqual({
      scope: { scope: 'all' },
      affectedKeys: ['10:m1', '20:m1'],
    });
    expect(resolveConfirmedBatchResetScope({ scope: 'all' }, [])).toBeNull();

    const stateSrc = readFileSync(
      resolve(process.cwd(), 'src/features/agent/pricing/useAgentPricingState.ts'),
      'utf8'
    );
    expect(stateSrc).toContain(
      'const allSpecKeys = useMemo(() => allSpecEntries.map((e) => e.key), [allSpecEntries]);'
    );
    expect(stateSrc).toContain('const confirmedScope: AgentBatchPricingScope = batchScope;');
    expect(stateSrc).toContain('resolveConfirmedBatchResetScope(confirmedScope, liveCtx.allSpecKeys)');
  });

  it('[W57-2] useAgentTierPay 在退出或切换账号时吊销在途升级支付世代并关闭旧会话收银弹窗', () => {
    const tierPaySrc = readFileSync(resolve(process.cwd(), 'src/features/agent/useAgentTierPay.tsx'), 'utf8');
    expect(tierPaySrc).toContain('const paySessionSeqRef = useRef(0);');
    expect(tierPaySrc).toContain('if (prevUserIdRef.current === sessionUserId) return;');
    expect(tierPaySrc).toContain('paySessionSeqRef.current += 1;');
    expect(tierPaySrc).toContain('setPayModalTier(null);');
    expect(tierPaySrc).toContain('setActiveIntent(null);');
    expect(tierPaySrc).toContain(
      'if (paySessionSeqRef.current !== reqSeq || latestUserIdRef.current !== reqUserId) return;'
    );
    expect(tierPaySrc).toContain(
      'if (paySessionSeqRef.current !== paidSeq || latestUserIdRef.current !== paidUserId) return;'
    );
  });

  it('[W57-3] AgentPrivateCatalogTab 具备同步防连击锁与跨商品切卡密面板草稿隔离', () => {
    const catalogSrc = readFileSync(
      resolve(process.cwd(), 'src/features/agent/AgentPrivateCatalogTab.tsx'),
      'utf8'
    );
    expect(catalogSrc).toContain('const importBusyRef = useRef(false);');
    expect(catalogSrc).toContain('const deleteProductBusyRef = useRef(false);');
    expect(catalogSrc).toContain('const deleteCardBusyRef = useRef(false);');
    expect(catalogSrc).toContain('const cardsScopeSeqRef = useRef(0);');
    expect(catalogSrc).toContain('if (cardsScopeSeqRef.current === reqSeq)');
    expect(catalogSrc).toContain('if (deletingProductId !== null || deleteProductBusyRef.current) return;');
    expect(catalogSrc).toContain('if (deletingCardId !== null || deleteCardBusyRef.current) return;');
  });

  it('[W57-4] AgentTicketsTab 在切换工单时清空回复草稿并加装同步防连击回复/升级锁', () => {
    const ticketsSrc = readFileSync(resolve(process.cwd(), 'src/features/agent/AgentTicketsTab.tsx'), 'utf8');
    expect(ticketsSrc).toContain('const replyBusyRef = useRef(false);');
    expect(ticketsSrc).toContain('const escalateBusyRef = useRef(false);');
    expect(ticketsSrc).toContain('const ticketScopeSeqRef = useRef(0);');
    expect(ticketsSrc).toContain('if (escalateMutation.isPending || escalateBusyRef.current) return;');
    expect(ticketsSrc).toContain(
      'if (!storeReplyText.trim() || replyMutation.isPending || replyBusyRef.current) return;'
    );
    expect(ticketsSrc).toContain('if (ticketScopeSeqRef.current === reqSeq)');
  });
});
