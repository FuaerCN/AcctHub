/**
 * 上游直采与多源智能路由中枢主面板
 */

import {
  ArrowRightLeft,
  FileText,
  GitBranch,
  Loader2,
  PlugZap,
  Plus,
  Server,
  ShieldAlert,
} from 'lucide-react';
import type React from 'react';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { UpstreamItemRecord, UpstreamSourceRecord } from '../../api/upstream.api';
import { fmt } from '../../i18n';
import { useAdminUpstreamI18n } from '../../i18n/namespaces/admin-upstream';
import {
  useSyncUpstreamSourceMutation,
  useUpstreamBindingsQuery,
  useUpstreamItemsQuery,
  useUpstreamLedgerQuery,
  useUpstreamSourcesQuery,
} from '../../queries/upstream.queries';
import type { AdminProductBrief } from './UpstreamBindSkuCard';
import { UpstreamSourcesTab } from './UpstreamSourcesTab';

const loadCatalogTab = () => import('./UpstreamCatalogTab');
const loadLedgerTab = () => import('./UpstreamLedgerTab').then((m) => ({ default: m.UpstreamLedgerTab }));
const loadLogsTab = () => import('./UpstreamLogsTab').then((m) => ({ default: m.UpstreamLogsTab }));
const loadSourceDrawer = () =>
  import('./UpstreamSourceDrawer').then((m) => ({ default: m.UpstreamSourceDrawer }));
const loadJsonDrawer = () => import('./UpstreamJsonDrawer').then((m) => ({ default: m.UpstreamJsonDrawer }));

const LazyUpstreamCatalogTab = lazy(loadCatalogTab);
const LazyUpstreamLedgerTab = lazy(loadLedgerTab);
const LazyUpstreamLogsTab = lazy(loadLogsTab);
const LazyUpstreamSourceDrawer = lazy(loadSourceDrawer);
const LazyUpstreamJsonDrawer = lazy(loadJsonDrawer);

interface AdminUpstreamPanelProps {
  categories: Array<{ id: number; name: string }>;
  products?: AdminProductBrief[];
  onStorefrontUpdated: () => void;
  showToast: (msg: string) => void;
}

type PanelView = 'sources' | 'catalog' | 'ledger' | 'logs';

function prefetchViewChunk(view: PanelView): void {
  if (view === 'catalog') void loadCatalogTab();
  else if (view === 'ledger') void loadLedgerTab();
  else if (view === 'logs') void loadLogsTab();
}

export function AdminUpstreamPanel({
  categories,
  products = [],
  onStorefrontUpdated,
  showToast,
}: AdminUpstreamPanelProps) {
  const au = useAdminUpstreamI18n();
  const [view, setView] = useState<PanelView>('sources');
  const [selectedSourceId, setSelectedSourceId] = useState<number | null>(null);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [inspectItem, setInspectItem] = useState<UpstreamItemRecord | null>(null);
  const [bindModalItem, setBindModalItem] = useState<UpstreamItemRecord | null>(null);
  const [editingSourceId, setEditingSourceId] = useState<number | 'new' | null>(null);
  const [editingSourceMeta, setEditingSourceMeta] = useState<UpstreamSourceRecord | null>(null);

  const sourcesQuery = useUpstreamSourcesQuery(true);
  const bindingsQuery = useUpstreamBindingsQuery(undefined, true);
  const itemsQuery = useUpstreamItemsQuery(view === 'catalog' ? selectedSourceId : null);
  const ledgerQuery = useUpstreamLedgerQuery(view === 'ledger');
  const syncSourceMutation = useSyncUpstreamSourceMutation();

  const sources = sourcesQuery.data?.sources ?? [];
  const logs = sourcesQuery.data?.logs ?? [];
  const summary = sourcesQuery.data?.summary ?? { pending_orders: 0, failed_orders: 0 };
  const bindings = bindingsQuery.data?.bindings ?? [];
  const items = itemsQuery.data?.items ?? [];

  useEffect(() => {
    if (sources.length === 0) {
      setSelectedSourceId(null);
      return;
    }
    if (!selectedSourceId || !sources.some((s) => s.id === selectedSourceId)) {
      setSelectedSourceId(sources[0].id);
    }
  }, [sources, selectedSourceId]);

  const handleSyncSource = useCallback(
    async (src: UpstreamSourceRecord) => {
      setSyncingId(src.id);
      try {
        const res = await syncSourceMutation.mutateAsync(src.id);
        showToast(
          res.alerts?.length
            ? `${res.message}${fmt(au.syncAlertsSuffix, { count: res.alerts.length })}`
            : res.message
        );
        setSelectedSourceId(src.id);
        onStorefrontUpdated();
      } catch (err) {
        showToast(err instanceof Error ? err.message : au.syncFailedFallback);
      } finally {
        setSyncingId(null);
      }
    },
    [au.syncAlertsSuffix, au.syncFailedFallback, onStorefrontUpdated, showToast, syncSourceMutation]
  );

  const handleEditSource = useCallback((src: UpstreamSourceRecord) => {
    setEditingSourceMeta(src);
    setEditingSourceId(src.id);
  }, []);

  const handleInspectItem = useCallback((item: UpstreamItemRecord) => {
    void loadJsonDrawer();
    setInspectItem(item);
  }, []);

  if (sourcesQuery.isLoading && sources.length === 0) {
    return (
      <div className="paper-card rounded-2xl p-12 flex items-center justify-center gap-2 text-xs">
        <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
        {au.loadingText}
      </div>
    );
  }

  if (sourcesQuery.error) {
    return (
      <div
        className="paper-card rounded-2xl p-6 border flex items-start gap-3 text-xs"
        style={{
          borderColor: 'var(--danger)',
          backgroundColor: 'var(--danger-soft)',
          color: 'var(--danger)',
        }}
      >
        <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" />
        <div>
          <div className="font-semibold text-sm">{au.errTitle}</div>
          <p className="mt-1">
            {sourcesQuery.error instanceof Error ? sourcesQuery.error.message : au.errFallback}
          </p>
        </div>
      </div>
    );
  }

  const totalExceptions = summary.pending_orders + summary.failed_orders;

  const subTabFallback = (
    <div className="paper-card rounded-2xl p-10 flex items-center justify-center gap-2 text-xs">
      <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
      {au.loadingText}
    </div>
  );

  return (
    <div className="space-y-5">
      <div
        className="paper-card rounded-2xl p-5 border flex flex-col lg:flex-row lg:items-center justify-between gap-4"
        style={{
          borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border-color))',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <PlugZap className="w-3.5 h-3.5" />
              {au.heroBadge}
            </span>
            <span className="text-[11px] font-mono-num" style={{ color: 'var(--ink-muted)' }}>
              {au.heroSub}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {(
              [
                { id: 'sources', label: fmt(au.tabSources, { count: sources.length }), icon: Server },
                { id: 'catalog', label: fmt(au.tabCatalog, { count: bindings.length }), icon: GitBranch },
                {
                  id: 'ledger',
                  label: `${au.tabLedger}${totalExceptions > 0 ? ` (${totalExceptions})` : ''}`,
                  icon: ArrowRightLeft,
                  alert: totalExceptions > 0,
                },
                { id: 'logs', label: fmt(au.tabLogs, { count: logs.length }), icon: FileText },
              ] as Array<{
                id: PanelView;
                label: string;
                icon: React.ComponentType<{ className?: string }>;
                alert?: boolean;
              }>
            ).map((t) => {
              const Icon = t.icon;
              const active = view === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onMouseEnter={() => prefetchViewChunk(t.id)}
                  onFocus={() => prefetchViewChunk(t.id)}
                  onClick={() => {
                    setView(t.id);
                    if (t.id === 'ledger' && ledgerQuery.data) void ledgerQuery.refetch();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active
                      ? 'var(--accent)'
                      : t.alert
                        ? 'var(--danger-soft)'
                        : 'var(--bg-canvas)',
                    color: active ? '#FAF9F5' : t.alert ? 'var(--danger)' : 'var(--ink-secondary)',
                    border: `1px solid ${active ? 'transparent' : t.alert ? 'var(--danger)' : 'var(--border-color)'}`,
                  }}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          onMouseEnter={() => void loadSourceDrawer()}
          onFocus={() => void loadSourceDrawer()}
          onClick={() => {
            setEditingSourceMeta(null);
            setEditingSourceId('new');
          }}
          className="h-9 inline-flex items-center justify-center gap-1.5 px-4 rounded-xl text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          <Plus className="w-4 h-4" />
          {au.addSourceBtn}
        </button>
      </div>

      {view === 'sources' && (
        <UpstreamSourcesTab
          sources={sources}
          syncingId={syncingId}
          onEditSource={handleEditSource}
          onSyncSource={handleSyncSource}
          showToast={showToast}
        />
      )}

      {view === 'catalog' && (
        <Suspense fallback={subTabFallback}>
          <LazyUpstreamCatalogTab
            bindings={bindings}
            sources={sources}
            selectedSourceId={selectedSourceId}
            items={items}
            itemsLoading={itemsQuery.isLoading}
            syncingId={syncingId}
            products={products}
            bindModalItem={bindModalItem}
            onSelectSource={setSelectedSourceId}
            onSyncSource={handleSyncSource}
            onInspectItem={handleInspectItem}
            onOpenBindModal={setBindModalItem}
            onCloseBindModal={() => setBindModalItem(null)}
            onStorefrontUpdated={onStorefrontUpdated}
            showToast={showToast}
          />
        </Suspense>
      )}

      {view === 'ledger' && (
        <Suspense fallback={subTabFallback}>
          <LazyUpstreamLedgerTab
            profitSummary={
              ledgerQuery.data?.profit_summary ?? {
                delivered_count: 0,
                gross_revenue: 0,
                total_commission: 0,
                total_upstream_cost: 0,
                net_profit: 0,
              }
            }
            exceptionOrders={ledgerQuery.data?.exception_orders ?? []}
            upOrders={ledgerQuery.data?.upstream_orders ?? []}
            sources={sources}
            ledgerLoading={ledgerQuery.isFetching}
            onRefresh={async () => {
              await ledgerQuery.refetch();
            }}
            showToast={showToast}
          />
        </Suspense>
      )}

      {view === 'logs' && (
        <Suspense fallback={subTabFallback}>
          <LazyUpstreamLogsTab logs={logs} />
        </Suspense>
      )}

      {editingSourceId !== null && (
        <Suspense fallback={null}>
          <LazyUpstreamSourceDrawer
            editingSourceId={editingSourceId}
            editingSourceMeta={editingSourceMeta}
            categories={categories}
            onClose={() => setEditingSourceId(null)}
            onSaved={(targetId) => setSelectedSourceId(targetId)}
            onStorefrontUpdated={onStorefrontUpdated}
            showToast={showToast}
          />
        </Suspense>
      )}

      {inspectItem !== null && (
        <Suspense fallback={null}>
          <LazyUpstreamJsonDrawer inspectItem={inspectItem} onClose={() => setInspectItem(null)} />
        </Suspense>
      )}
    </div>
  );
}
