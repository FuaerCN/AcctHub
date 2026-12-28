/**
 * 分站商品选品与多 SKU 自主定价状态管理 Hook
 */

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type AgentPricingProductRow, agentApi } from '../../../api/agent.api';
import { invalidateOuterStorefrontQueries } from '../../../app/query-client';
import { openConfirm } from '../../../components/ConfirmDialog';
import { fmt } from '../../../i18n';
import { useAgentPricingI18n } from '../../../i18n/namespaces/agent-pricing';
import { toast as globalToast } from '../../../lib/toast';
import {
  useAgentBatchPricingMutation,
  useAgentPricingQuery,
  useAgentSetCustomPriceMutation,
  useAgentUpdateProductOverrideMutation,
} from '../../../queries/agent.queries';
import { queryKeys } from '../../../queries/query-keys';
import {
  type AgentBatchPricingScope,
  filterAgentPricingProducts,
  parseDirtySpecDraftPrice,
  pruneStaleSetKeys,
  reconcilePricingDrafts,
  resolveConfirmedBatchResetScope,
  runDirtySpecSaveBatch,
  stageForceSyncKeys,
} from './agent-pricing-helpers';

export {
  type AgentBatchPricingScope,
  filterAgentPricingProducts,
  parseDirtySpecDraftPrice,
  pruneStaleSetKeys,
  reconcilePricingDrafts,
  resolveConfirmedBatchResetScope,
  runDirtySpecSaveBatch,
  stageForceSyncKeys,
};

const PRICING_PAGE_SIZE = 10;

export function useAgentPricingState() {
  const qc = useQueryClient();
  const ap = useAgentPricingI18n();
  const pricingQuery = useAgentPricingQuery(true);
  const setCustomPriceMutation = useAgentSetCustomPriceMutation();
  const batchPricingMutation = useAgentBatchPricingMutation();
  const updateOverrideMutation = useAgentUpdateProductOverrideMutation();
  const items = pricingQuery.data?.items ?? [];
  const tierName = pricingQuery.data?.tier_name ?? '';
  const discountRate = pricingQuery.data?.discount_rate ?? 0.9;
  const invalidatePricingCachesOnce = useCallback(() => {
    void qc.invalidateQueries({ queryKey: queryKeys.agentPricing() });
    void invalidateOuterStorefrontQueries({ me: false, catalog: true, bootstrap: false });
  }, [qc]);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const lastServerPricesRef = useRef<Record<string, string>>({});
  const forceSyncKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const priceWriteBusyRef = useRef(false);
  const confirmingBatchResetRef = useRef(false);
  const togglingBusyRef = useRef(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savingProductId, setSavingProductId] = useState<number | null>(null);
  const [savingAllDirty, setSavingAllDirty] = useState(false);
  const [togglingProductId, setTogglingProductId] = useState<number | null>(null);

  // 默认全部折叠，仅由用户点击展开或“全部展开规格”触发
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());

  const [query, setQueryRaw] = useState('');
  const [listingFilter, setListingFilterRaw] = useState<'all' | 'listed' | 'hidden'>('all');
  const [page, setPage] = useState(1);
  const setQuery = useCallback((v: string) => {
    setQueryRaw(v);
    setPage(1);
  }, []);
  const setListingFilter = useCallback((v: 'all' | 'listed' | 'hidden') => {
    setListingFilterRaw(v);
    setPage(1);
  }, []);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const [batchMode, setBatchMode] = useState<'markup_cost_pct' | 'markup_main_pct' | 'markup_cost_fixed'>(
    'markup_cost_pct'
  );
  const [batchValue, setBatchValue] = useState<number>(25);
  const [batchRounding, setBatchRounding] = useState<'none' | 'integer' | 'point9'>('point9');
  const [batchApplying, setBatchApplying] = useState(false);
  const [editingProd, setEditingProd] = useState<AgentPricingProductRow | null>(null);

  useEffect(() => {
    const dataItems = pricingQuery.data?.items;
    if (!dataItems) return;
    const validProductIds = new Set<number>();
    const validSpecKeys = new Set<string>();
    for (const p of dataItems) {
      validProductIds.add(p.product_id);
      for (const s of p.specs) {
        validSpecKeys.add(`${p.product_id}:${s.spec_id}`);
      }
    }
    const nextDrafts = reconcilePricingDrafts(
      draftsRef.current,
      lastServerPricesRef.current,
      forceSyncKeysRef.current,
      dataItems
    );
    if (nextDrafts !== draftsRef.current) {
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
    }
    setSelectedKeys((prev) => pruneStaleSetKeys(prev, validSpecKeys));
    setExpandedIds((prev) => pruneStaleSetKeys(prev, validProductIds));
    setEditingProd((prev) => {
      if (!prev) return null;
      return dataItems.find((item) => item.product_id === prev.product_id) ?? null;
    });
  }, [pricingQuery.data]);

  const pricingErr = pricingQuery.error instanceof Error ? pricingQuery.error.message : '';
  useEffect(() => {
    if (pricingErr) globalToast.error(pricingErr);
  }, [pricingErr]);

  const showToast = useCallback((msg: string) => {
    globalToast.auto(msg);
  }, []);

  const setError = useCallback((msg: string) => {
    if (msg) globalToast.error(msg);
    else globalToast.clearErrors();
  }, []);

  const filteredProducts = useMemo(
    () => filterAgentPricingProducts(items, query, listingFilter),
    [items, query, listingFilter]
  );

  const allSpecEntries = useMemo(() => {
    const list: Array<{
      key: string;
      product_id: number;
      spec_id: string;
      cost_price: number;
      effective_sell_price: number;
    }> = [];
    for (const p of items) {
      for (const s of p.specs) {
        list.push({
          key: `${p.product_id}:${s.spec_id}`,
          product_id: p.product_id,
          spec_id: s.spec_id,
          cost_price: s.cost_price,
          effective_sell_price: s.effective_sell_price,
        });
      }
    }
    return list;
  }, [items]);

  const filteredSpecEntries = useMemo(() => {
    const list: Array<{ key: string; product_id: number; spec_id: string }> = [];
    for (const p of filteredProducts) {
      for (const s of p.specs) {
        list.push({ key: `${p.product_id}:${s.spec_id}`, product_id: p.product_id, spec_id: s.spec_id });
      }
    }
    return list;
  }, [filteredProducts]);

  const dirtySpecList = useMemo(
    () =>
      allSpecEntries.filter(
        (e) => parseDirtySpecDraftPrice(drafts[e.key], e.cost_price, e.effective_sell_price) !== null
      ),
    [allSpecEntries, drafts]
  );

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PRICING_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pagedProducts = useMemo(
    () => filteredProducts.slice((safePage - 1) * PRICING_PAGE_SIZE, safePage * PRICING_PAGE_SIZE),
    [filteredProducts, safePage]
  );

  const allFilteredSelected =
    filteredSpecEntries.length > 0 && filteredSpecEntries.every((e) => selectedKeys.has(e.key));
  const anyExpanded =
    filteredProducts.length > 0 && filteredProducts.some((p) => expandedIds.has(p.product_id));
  const toggleExpandAll = () => {
    setExpandedIds(anyExpanded ? new Set() : new Set(filteredProducts.map((p) => p.product_id)));
  };

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const allNowSelected =
        filteredSpecEntries.length > 0 && filteredSpecEntries.every((e) => prev.has(e.key));
      const next = new Set(prev);
      for (const e of filteredSpecEntries) {
        if (allNowSelected) next.delete(e.key);
        else next.add(e.key);
      }
      return next;
    });
  };

  const toggleSelectProduct = useCallback((p: AgentPricingProductRow) => {
    const keys = p.specs.map((s) => `${p.product_id}:${s.spec_id}`);
    if (keys.length === 0) return;
    setSelectedKeys((prev) => {
      const allChecked = keys.every((k) => prev.has(k));
      const next = new Set(prev);
      for (const k of keys) {
        if (allChecked) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  }, []);

  const batchScope = useMemo(():
    | { targets: Array<{ product_id: number; spec_id: string }> }
    | { scope: 'all' } => {
    if (selectedKeys.size > 0) {
      return {
        targets: allSpecEntries
          .filter((e) => selectedKeys.has(e.key))
          .map((e) => ({ product_id: e.product_id, spec_id: e.spec_id })),
      };
    }
    if (query.trim() || listingFilter !== 'all') {
      return { targets: filteredSpecEntries.map((e) => ({ product_id: e.product_id, spec_id: e.spec_id })) };
    }
    return { scope: 'all' };
  }, [allSpecEntries, filteredSpecEntries, listingFilter, query, selectedKeys]);

  const batchTargetCount = 'targets' in batchScope ? batchScope.targets.length : allSpecEntries.length;

  const batchScopeLabel =
    selectedKeys.size > 0
      ? fmt(ap.stateScopeSelected, { count: batchTargetCount })
      : query.trim() || listingFilter !== 'all'
        ? fmt(ap.stateScopeFiltered, { count: filteredSpecEntries.length })
        : fmt(ap.stateScopeAll, { count: allSpecEntries.length });

  const allSpecKeys = useMemo(() => allSpecEntries.map((e) => e.key), [allSpecEntries]);

  const latestBatchContextRef = useRef({
    batchScope,
    batchTargetCount,
    batchScopeLabel,
    allSpecKeys,
  });
  latestBatchContextRef.current = {
    batchScope,
    batchTargetCount,
    batchScopeLabel,
    allSpecKeys,
  };

  const handleSaveSpec = useCallback(
    async (productId: number, specId: string) => {
      if (priceWriteBusyRef.current) return;
      const key = `${productId}:${specId}`;
      const raw = (draftsRef.current[key] ?? '').trim();
      const val = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(val) || val <= 0) {
        setError(ap.stateInvalidPriceErr);
        return;
      }
      priceWriteBusyRef.current = true;
      setSavingKey(key);
      setError('');
      const staged = stageForceSyncKeys(forceSyncKeysRef.current, [key]);
      try {
        await setCustomPriceMutation.mutateAsync({
          product_id: productId,
          spec_id: specId,
          custom_price: val,
        });
        lastServerPricesRef.current[key] = String(val);
        if (mountedRef.current) showToast(ap.statePriceSavedToast);
      } catch (err) {
        staged.rollback();
        if (mountedRef.current) setError(err instanceof Error ? err.message : ap.statePriceSaveErr);
      } finally {
        priceWriteBusyRef.current = false;
        if (mountedRef.current) setSavingKey(null);
      }
    },
    [
      ap.stateInvalidPriceErr,
      ap.statePriceSaveErr,
      ap.statePriceSavedToast,
      setCustomPriceMutation,
      setError,
      showToast,
    ]
  );

  const handleResetSpec = useCallback(
    async (productId: number, specId: string) => {
      if (priceWriteBusyRef.current) return;
      const key = `${productId}:${specId}`;
      priceWriteBusyRef.current = true;
      setSavingKey(key);
      setError('');
      const staged = stageForceSyncKeys(forceSyncKeysRef.current, [key]);
      try {
        await setCustomPriceMutation.mutateAsync({
          product_id: productId,
          spec_id: specId,
          custom_price: null,
        });
        if (mountedRef.current) showToast(ap.stateResetSingleToast);
      } catch (err) {
        staged.rollback();
        if (mountedRef.current) setError(err instanceof Error ? err.message : ap.stateResetErr);
      } finally {
        priceWriteBusyRef.current = false;
        if (mountedRef.current) setSavingKey(null);
      }
    },
    [ap.stateResetErr, ap.stateResetSingleToast, setCustomPriceMutation, setError, showToast]
  );

  const handleSaveProductDirty = useCallback(
    async (p: AgentPricingProductRow) => {
      if (priceWriteBusyRef.current) return;
      const currentDrafts = draftsRef.current;
      const dirty = p.specs.filter(
        (s) =>
          parseDirtySpecDraftPrice(
            currentDrafts[`${p.product_id}:${s.spec_id}`],
            s.cost_price,
            s.effective_sell_price
          ) !== null
      );
      if (dirty.length === 0) return;
      priceWriteBusyRef.current = true;
      setSavingProductId(p.product_id);
      setError('');
      try {
        const savedCount = await runDirtySpecSaveBatch({
          entries: dirty.map((s) => {
            const key = `${p.product_id}:${s.spec_id}`;
            return {
              key,
              product_id: p.product_id,
              spec_id: s.spec_id,
              custom_price: Number(currentDrafts[key]),
            };
          }),
          savePrice: agentApi.setCustomPrice,
          onEntrySaved: (key, priceStr) => {
            forceSyncKeysRef.current.add(key);
            lastServerPricesRef.current[key] = priceStr;
          },
          onInvalidateOnce: invalidatePricingCachesOnce,
        });
        if (mountedRef.current) {
          showToast(fmt(ap.stateBatchProdSavedToast, { title: p.title, count: savedCount }));
        }
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : ap.stateBatchProdErr);
      } finally {
        priceWriteBusyRef.current = false;
        if (mountedRef.current) setSavingProductId(null);
      }
    },
    [ap.stateBatchProdErr, ap.stateBatchProdSavedToast, invalidatePricingCachesOnce, setError, showToast]
  );

  const handleSaveAllDirty = async () => {
    if (dirtySpecList.length === 0 || priceWriteBusyRef.current) return;
    const currentDrafts = draftsRef.current;
    priceWriteBusyRef.current = true;
    setSavingAllDirty(true);
    setError('');
    try {
      const savedCount = await runDirtySpecSaveBatch({
        entries: dirtySpecList.map((entry) => ({
          key: entry.key,
          product_id: entry.product_id,
          spec_id: entry.spec_id,
          custom_price: Number(currentDrafts[entry.key]),
        })),
        savePrice: agentApi.setCustomPrice,
        onEntrySaved: (key, priceStr) => {
          forceSyncKeysRef.current.add(key);
          lastServerPricesRef.current[key] = priceStr;
        },
        onInvalidateOnce: invalidatePricingCachesOnce,
      });
      if (mountedRef.current) showToast(fmt(ap.stateSaveAllToast, { count: savedCount }));
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : ap.stateSaveAllErr);
    } finally {
      priceWriteBusyRef.current = false;
      if (mountedRef.current) setSavingAllDirty(false);
    }
  };

  const handleBatchApply = async () => {
    if (batchTargetCount === 0 || priceWriteBusyRef.current) return;
    const affected =
      'targets' in batchScope
        ? batchScope.targets.map((t) => `${t.product_id}:${t.spec_id}`)
        : allSpecEntries.map((e) => e.key);
    priceWriteBusyRef.current = true;
    setBatchApplying(true);
    setError('');
    const staged = stageForceSyncKeys(forceSyncKeysRef.current, affected);
    try {
      const res = await batchPricingMutation.mutateAsync({
        mode: batchMode,
        value: batchValue,
        rounding: batchRounding,
        ...batchScope,
      });
      if (!mountedRef.current) return;
      setSelectedKeys(new Set());
      showToast(fmt(ap.stateBatchAppliedToast, { count: res.updated_count }));
    } catch (err) {
      staged.rollback();
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : ap.stateBatchFailErr);
      }
    } finally {
      priceWriteBusyRef.current = false;
      if (mountedRef.current) {
        setBatchApplying(false);
      }
    }
  };

  const handleBatchReset = async () => {
    if (batchTargetCount === 0 || priceWriteBusyRef.current || confirmingBatchResetRef.current) return;
    const confirmedScope: AgentBatchPricingScope = batchScope;
    const confirmedScopeLabel = batchScopeLabel;
    confirmingBatchResetRef.current = true;
    let ok = false;
    try {
      ok = await openConfirm({
        title: ap.stateResetBatchTitle,
        description: fmt(ap.stateResetBatchDesc, { scope: confirmedScopeLabel }),
        confirmLabel: ap.stateResetBatchConfirm,
        tone: 'accent',
      });
    } finally {
      confirmingBatchResetRef.current = false;
    }
    if (!mountedRef.current) return;
    const liveCtx = latestBatchContextRef.current;
    if (!ok || priceWriteBusyRef.current) return;
    const resolved = resolveConfirmedBatchResetScope(confirmedScope, liveCtx.allSpecKeys);
    if (!resolved) return;
    priceWriteBusyRef.current = true;
    setBatchApplying(true);
    setError('');
    const staged = stageForceSyncKeys(forceSyncKeysRef.current, resolved.affectedKeys);
    try {
      await batchPricingMutation.mutateAsync({ mode: 'reset_all', ...resolved.scope });
      if (!mountedRef.current) return;
      setSelectedKeys(new Set());
      showToast(fmt(ap.stateResetBatchToast, { scope: confirmedScopeLabel }));
    } catch (err) {
      staged.rollback();
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : ap.stateResetBatchErr);
      }
    } finally {
      priceWriteBusyRef.current = false;
      if (mountedRef.current) {
        setBatchApplying(false);
      }
    }
  };

  const handleToggleListing = useCallback(
    async (p: AgentPricingProductRow) => {
      if (togglingBusyRef.current) return;
      togglingBusyRef.current = true;
      setTogglingProductId(p.product_id);
      setError('');
      try {
        await updateOverrideMutation.mutateAsync({
          productId: p.product_id,
          payload: { is_listed: !p.is_listed },
        });
        if (!mountedRef.current) return;
        showToast(
          p.is_listed
            ? fmt(ap.stateToggleUnlistedToast, { title: p.title })
            : fmt(ap.stateToggleListedToast, { title: p.title })
        );
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : ap.stateToggleErr);
        }
      } finally {
        togglingBusyRef.current = false;
        if (mountedRef.current) {
          setTogglingProductId(null);
        }
      }
    },
    [
      ap.stateToggleErr,
      ap.stateToggleListedToast,
      ap.stateToggleUnlistedToast,
      setError,
      showToast,
      updateOverrideMutation,
    ]
  );

  const listedCount = useMemo(() => items.filter((p) => p.is_listed).length, [items]);

  return {
    pricingQuery,
    items,
    tierName,
    discountRate,
    drafts,
    setDrafts,
    savingKey,
    savingProductId,
    savingAllDirty,
    togglingProductId,
    showToast,
    setError,
    expandedIds,
    setExpandedIds,
    query,
    setQuery,
    listingFilter,
    setListingFilter,
    selectedKeys,
    setSelectedKeys,
    batchMode,
    setBatchMode,
    batchValue,
    setBatchValue,
    batchRounding,
    setBatchRounding,
    batchApplying,
    editingProd,
    setEditingProd,
    filteredProducts,
    pagedProducts,
    page: safePage,
    totalPages,
    setPage,
    allSpecEntries,
    filteredSpecEntries,
    dirtySpecList,
    allFilteredSelected,
    anyExpanded,
    toggleExpandAll,
    batchScopeLabel,
    batchTargetCount,
    listedCount,
    toggleSelectAllFiltered,
    toggleSelectProduct,
    handleSaveSpec,
    handleResetSpec,
    handleSaveProductDirty,
    handleSaveAllDirty,
    handleBatchApply,
    handleBatchReset,
    handleToggleListing,
  };
}
