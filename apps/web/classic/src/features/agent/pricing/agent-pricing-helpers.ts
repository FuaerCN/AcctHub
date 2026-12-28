import type { AgentPricingProductRow } from '../../../api/agent.api';

/**
 * 在发起改价/重置/批量调价 Mutation 前预先登记待强制对齐的规格键，
 * 确保 TanStack Query onSuccess 内同步触发的重拉不会将待覆盖的旧输入误判为未保存 dirty 草稿；
 * 若请求抛错则仅回滚本次新增登记的键，不会丢失用户本地草稿。
 */
export function stageForceSyncKeys(
  forceSyncKeys: Set<string>,
  keys: readonly string[]
): { rollback: () => void } {
  const newlyAdded: string[] = [];
  for (const key of keys) {
    if (!forceSyncKeys.has(key)) {
      forceSyncKeys.add(key);
      newlyAdded.push(key);
    }
  }
  return {
    rollback: () => {
      for (const key of newlyAdded) {
        forceSyncKeys.delete(key);
      }
    },
  };
}

/** 批量提交规格改价并在收尾时合并执行单次缓存失效（即便中途部分失败也同步已持久化条目，消除 N 次重拉风暴） */
export async function runDirtySpecSaveBatch(params: {
  entries: Array<{ key: string; product_id: number; spec_id: string; custom_price: number }>;
  savePrice: (payload: { product_id: number; spec_id: string; custom_price: number }) => Promise<unknown>;
  onEntrySaved: (key: string, priceStr: string) => void;
  onInvalidateOnce: () => unknown;
}): Promise<number> {
  let savedCount = 0;
  try {
    for (const entry of params.entries) {
      await params.savePrice({
        product_id: entry.product_id,
        spec_id: entry.spec_id,
        custom_price: entry.custom_price,
      });
      params.onEntrySaved(entry.key, String(entry.custom_price));
      savedCount += 1;
    }
    return savedCount;
  } finally {
    if (savedCount > 0) {
      await params.onInvalidateOnce();
    }
  }
}

/** 合并服务端定价刷新与本地草稿：保留用户未保存的 dirty 草稿，仅同步未改过或强制刷新的规格，并清理已下线 SKU */
export function reconcilePricingDrafts(
  prevDrafts: Record<string, string>,
  lastServerPrices: Record<string, string>,
  forceSyncKeys: Set<string>,
  dataItems: AgentPricingProductRow[]
): Record<string, string> {
  let changed = false;
  const next: Record<string, string> = { ...prevDrafts };
  const liveKeys = new Set<string>();

  for (const p of dataItems) {
    for (const s of p.specs) {
      const key = `${p.product_id}:${s.spec_id}`;
      liveKeys.add(key);
      const serverStr = String(s.effective_sell_price);
      const prevServerStr = lastServerPrices[key];
      const forceSync = forceSyncKeys.has(key);
      const hasPrev = Object.hasOwn(prevDrafts, key);
      const isDirty = hasPrev && prevServerStr !== undefined && prevDrafts[key] !== prevServerStr;
      if (!hasPrev || forceSync || !isDirty) {
        if (next[key] !== serverStr) {
          next[key] = serverStr;
          changed = true;
        }
      }
      lastServerPrices[key] = serverStr;
      forceSyncKeys.delete(key);
    }
  }

  for (const oldKey of Object.keys(lastServerPrices)) {
    if (!liveKeys.has(oldKey)) {
      delete lastServerPrices[oldKey];
      forceSyncKeys.delete(oldKey);
      if (Object.hasOwn(next, oldKey)) {
        delete next[oldKey];
        changed = true;
      }
    }
  }

  return changed ? next : prevDrafts;
}

/** 剔除集合中已不存在于最新合法集合内的陈旧键；若无变化则保持原 Set 引用稳定防重渲染 */
export function pruneStaleSetKeys<T>(prev: Set<T>, validKeys: ReadonlySet<T>): Set<T> {
  if (prev.size === 0) return prev;
  let hasStale = false;
  for (const k of prev) {
    if (!validKeys.has(k)) {
      hasStale = true;
      break;
    }
  }
  if (!hasStale) return prev;
  const next = new Set<T>();
  for (const k of prev) {
    if (validKeys.has(k)) next.add(k);
  }
  return next;
}

/** 严格校验草稿输入是否为相对当前售价产生变更的合法非空数值（拦截 Number('') === 0 误判） */
export function parseDirtySpecDraftPrice(
  rawDraft: string | undefined,
  costPrice: number,
  effectiveSellPrice: number
): number | null {
  if (rawDraft === undefined) return null;
  const trimmed = rawDraft.trim();
  if (!trimmed) return null;
  const val = Number(trimmed);
  if (!Number.isFinite(val) || val < costPrice) return null;
  return Math.abs(val - effectiveSellPrice) > 0.001 ? val : null;
}

/** 单遍高效筛选分站定价商品与匹配 SKU（空搜索且全量状态时零新数组分配） */
export function filterAgentPricingProducts(
  items: AgentPricingProductRow[],
  rawQuery: string,
  listingFilter: 'all' | 'listed' | 'hidden'
): AgentPricingProductRow[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q && listingFilter === 'all') return items;

  const out: AgentPricingProductRow[] = [];
  for (const p of items) {
    if (listingFilter === 'listed' && !p.is_listed) continue;
    if (listingFilter === 'hidden' && p.is_listed) continue;
    if (!q) {
      out.push(p);
      continue;
    }
    const titleMatched = p.title.toLowerCase().includes(q) || p.original_title.toLowerCase().includes(q);
    if (titleMatched) {
      out.push(p);
      continue;
    }
    const matchedSpecs = p.specs.filter((s) => s.spec_name.toLowerCase().includes(q));
    if (matchedSpecs.length > 0) {
      out.push({ ...p, specs: matchedSpecs });
    }
  }
  return out;
}

export type AgentBatchPricingScope =
  | { scope: 'all' }
  | { targets: Array<{ product_id: number; spec_id: string }> };

/**
 * 收敛批量重置确认弹窗通过后的最终目标范围：
 * - 若确认的是显式 targets，则仅与最新存活 SKU 求交集，防止选中项被后台刷新清空后静默扩大为全量重置；
 * - 若确认的是全量 scope:'all'，则按最新存活 SKU 全量执行。
 */
export function resolveConfirmedBatchResetScope(
  confirmedScope: AgentBatchPricingScope,
  liveAllSpecKeys: readonly string[]
): { scope: AgentBatchPricingScope; affectedKeys: string[] } | null {
  if (liveAllSpecKeys.length === 0) return null;
  if ('targets' in confirmedScope) {
    const liveSet = new Set(liveAllSpecKeys);
    const keptTargets: Array<{ product_id: number; spec_id: string }> = [];
    const affectedKeys: string[] = [];
    for (const target of confirmedScope.targets) {
      const key = `${target.product_id}:${target.spec_id}`;
      if (liveSet.has(key)) {
        keptTargets.push(target);
        affectedKeys.push(key);
      }
    }
    if (keptTargets.length === 0) return null;
    return { scope: { targets: keptTargets }, affectedKeys };
  }
  return { scope: { scope: 'all' }, affectedKeys: [...liveAllSpecKeys] };
}
