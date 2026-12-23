import { describe, expect, it, vi } from 'vitest';
import type { AgentPricingProductRow } from '../../../api/agent.api';
import { accountZhCN } from '../../../i18n/namespaces/account/zh-CN';
import { adminCoreZhCN } from '../../../i18n/namespaces/admin-core/zh-CN';
import { commerceZhCN } from '../../../i18n/namespaces/commerce/zh-CN';
import { riskControlZhCN } from '../../../i18n/namespaces/risk-control/zh-CN';
import { saasZhCN } from '../../../i18n/namespaces/saas/zh-CN';
import { reconcileKeyValueDraft } from '../../../lib/draftReconcile';
import { resolveAgentStoreOrderStatusMeta } from '../AgentStoreOrdersMembersTabs';
import { reconcilePricingDrafts, runDirtySpecSaveBatch } from './useAgentPricingState';

function buildPricingItems(sellPriceA: number, sellPriceB: number): AgentPricingProductRow[] {
  return [
    {
      product_id: 1,
      title: '商品 A',
      original_title: '商品 A',
      subtitle: '',
      original_subtitle: '',
      original_detail_markdown: '',
      original_risk_notice: '',
      is_listed: true,
      has_content_override: false,
      override: null,
      specs: [
        {
          spec_id: 'default',
          spec_name: '默认规格',
          main_price: 20,
          cost_price: 10,
          default_sell_price: 15,
          custom_price: null,
          effective_sell_price: sellPriceA,
          estimated_profit: sellPriceA - 10,
        },
      ],
    },
    {
      product_id: 2,
      title: '商品 B',
      original_title: '商品 B',
      subtitle: '',
      original_subtitle: '',
      original_detail_markdown: '',
      original_risk_notice: '',
      is_listed: true,
      has_content_override: false,
      override: null,
      specs: [
        {
          spec_id: 'pro',
          spec_name: '专业版',
          main_price: 40,
          cost_price: 20,
          default_sell_price: 30,
          custom_price: null,
          effective_sell_price: sellPriceB,
          estimated_profit: sellPriceB - 20,
        },
      ],
    },
  ];
}

describe('reconcilePricingDrafts 后台 refetch 防覆盖 dirty 草稿', () => {
  it('后台刷新数据时保留用户已修改但未保存的售价草稿，仅同步未改动的规格', () => {
    const lastServerPrices: Record<string, string> = {};
    const forceSyncKeys = new Set<string>();

    const initialDrafts = reconcilePricingDrafts(
      {},
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(15, 30)
    );
    expect(initialDrafts).toEqual({
      '1:default': '15',
      '2:pro': '30',
    });

    const userEditedDrafts = {
      ...initialDrafts,
      '1:default': '18.5',
    };

    const afterBgRefetch = reconcilePricingDrafts(
      userEditedDrafts,
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(16, 35)
    );

    expect(afterBgRefetch['1:default']).toBe('18.5');
    expect(afterBgRefetch['2:pro']).toBe('35');
    expect(lastServerPrices['1:default']).toBe('16');
  });

  it('主动保存或批量重置加入 forceSyncKeys 后会强制同步为服务端最新价并清空标记', () => {
    const lastServerPrices: Record<string, string> = {
      '1:default': '15',
      '2:pro': '30',
    };
    const forceSyncKeys = new Set<string>(['1:default']);

    const drafts = reconcilePricingDrafts(
      { '1:default': '18.5', '2:pro': '30' },
      lastServerPrices,
      forceSyncKeys,
      buildPricingItems(19, 30)
    );

    expect(drafts['1:default']).toBe('19');
    expect(forceSyncKeys.has('1:default')).toBe(false);
  });
});

describe('Wave 24 工作台批量改价单次缓存失效、配置草稿增量调和与状态徽标本地化', () => {
  it('runDirtySpecSaveBatch 将 N 次规格改价收敛为单次收尾失效，中途异常仍同步已落库条目', async () => {
    const savedKeys: Array<[string, string]> = [];
    const onInvalidateOnce = vi.fn();
    const savePrice = vi.fn().mockResolvedValue({ ok: true });

    const entries = Array.from({ length: 12 }, (_, idx) => ({
      key: `1:spec-${idx}`,
      product_id: 1,
      spec_id: `spec-${idx}`,
      custom_price: 20 + idx,
    }));

    const count = await runDirtySpecSaveBatch({
      entries,
      savePrice,
      onEntrySaved: (k, v) => savedKeys.push([k, v]),
      onInvalidateOnce,
    });

    expect(count).toBe(12);
    expect(savePrice).toHaveBeenCalledTimes(12);
    expect(onInvalidateOnce).toHaveBeenCalledTimes(1);
    expect(savedKeys).toHaveLength(12);

    // 部分失败场景：前 3 项成功、第 4 项抛错时，仍触发 1 次缓存失效以同步前 3 项；首项即失败则 0 次失效
    const partialInvalidate = vi.fn();
    let callIdx = 0;
    await expect(
      runDirtySpecSaveBatch({
        entries: entries.slice(0, 5),
        savePrice: async () => {
          callIdx += 1;
          if (callIdx === 4) throw new Error('network timeout');
          return { ok: true };
        },
        onEntrySaved: vi.fn(),
        onInvalidateOnce: partialInvalidate,
      })
    ).rejects.toThrow('network timeout');
    expect(partialInvalidate).toHaveBeenCalledTimes(1);

    const zeroInvalidate = vi.fn();
    await expect(
      runDirtySpecSaveBatch({
        entries: entries.slice(0, 2),
        savePrice: async () => {
          throw new Error('first failed');
        },
        onEntrySaved: vi.fn(),
        onInvalidateOnce: zeroInvalidate,
      })
    ).rejects.toThrow('first failed');
    expect(zeroInvalidate).toHaveBeenCalledTimes(0);
  });

  it('reconcileKeyValueDraft 在总控/分站后台自动 refetch 时保留脏字段并维持无变化引用稳定', () => {
    const serverSnap: Record<string, string> = {};
    const initial = reconcileKeyValueDraft({}, serverSnap, {
      brand_name: 'AcctHub',
      brand_tagline: '初始标语',
      fx_updated_at: '2026-12-12T00:00:00Z',
    });
    expect(initial).toEqual({
      brand_name: 'AcctHub',
      brand_tagline: '初始标语',
      fx_updated_at: '2026-12-12T00:00:00Z',
    });

    // 服务端无任何变化时直接复用同一对象引用，避免子面板无意义重渲染
    const unchanged = reconcileKeyValueDraft(initial, serverSnap, {
      brand_name: 'AcctHub',
      brand_tagline: '初始标语',
      fx_updated_at: '2026-12-12T00:00:00Z',
    });
    expect(unchanged).toBe(initial);

    // 管理员修改 brand_tagline 未保存期间，后台汇率同步更新了 fx_updated_at
    const dirtyDraft = { ...initial, brand_tagline: '正在编辑的新标语' };
    const reconciled = reconcileKeyValueDraft(dirtyDraft, serverSnap, {
      brand_name: 'AcctHub V2',
      brand_tagline: '旧服务端标语变化',
      fx_updated_at: '2026-12-12T01:00:00Z',
    });
    expect(reconciled.brand_tagline).toBe('正在编辑的新标语');
    expect(reconciled.brand_name).toBe('AcctHub V2');
    expect(reconciled.fx_updated_at).toBe('2026-12-12T01:00:00Z');
  });

  it('resolveAgentStoreOrderStatusMeta 将全量订单数据库状态映射为本地化徽标文案', () => {
    const dicts = {
      rf: riskControlZhCN,
      ac: adminCoreZhCN,
      ss: saasZhCN,
      cm: commerceZhCN,
      acc: accountZhCN,
    };
    expect(resolveAgentStoreOrderStatusMeta('delivered', dicts).label).toBe(
      riskControlZhCN.ordFilterDelivered
    );
    expect(resolveAgentStoreOrderStatusMeta('awaiting_agent_funding', dicts).label).toBe(
      saasZhCN.payAwaitingFundingBadge
    );
    expect(resolveAgentStoreOrderStatusMeta('grouping', dicts).label).toBe(commerceZhCN.statusGrouping);
    expect(resolveAgentStoreOrderStatusMeta('risk_review', dicts).label).toBe(
      riskControlZhCN.ordStatusRiskReview
    );
    expect(resolveAgentStoreOrderStatusMeta('fulfillment_failed', dicts).label).toBe(
      riskControlZhCN.ordFilterFailed
    );
    expect(resolveAgentStoreOrderStatusMeta('expired', dicts).label).toBe(accountZhCN.statusOrderClosed);
  });
});
