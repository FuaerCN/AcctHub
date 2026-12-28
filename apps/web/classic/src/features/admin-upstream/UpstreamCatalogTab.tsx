/**
 * 上游采品目录与 SKU 多源路由矩阵分栏（按需懒加载子包）
 */

import { lazy, memo, Suspense } from 'react';
import type { UpstreamBindingRecord, UpstreamItemRecord, UpstreamSourceRecord } from '../../api/upstream.api';
import { UpstreamBindingsTable } from './UpstreamBindingsTable';
import type { AdminProductBrief } from './UpstreamBindSkuCard';
import { UpstreamItemsTable } from './UpstreamItemsTable';

const LazyUpstreamBindSkuCard = lazy(() =>
  import('./UpstreamBindSkuCard').then((m) => ({ default: m.UpstreamBindSkuCard }))
);

export interface UpstreamCatalogTabProps {
  bindings: UpstreamBindingRecord[];
  sources: UpstreamSourceRecord[];
  selectedSourceId: number | null;
  items: UpstreamItemRecord[];
  itemsLoading: boolean;
  syncingId: number | null;
  products: AdminProductBrief[];
  bindModalItem: UpstreamItemRecord | null;
  onSelectSource: (id: number) => void;
  onSyncSource: (src: UpstreamSourceRecord) => Promise<void>;
  onInspectItem: (item: UpstreamItemRecord) => void;
  onOpenBindModal: (item: UpstreamItemRecord) => void;
  onCloseBindModal: () => void;
  onStorefrontUpdated: () => void;
  showToast: (msg: string) => void;
}

export const UpstreamCatalogTab = memo(function UpstreamCatalogTab({
  bindings,
  sources,
  selectedSourceId,
  items,
  itemsLoading,
  syncingId,
  products,
  bindModalItem,
  onSelectSource,
  onSyncSource,
  onInspectItem,
  onOpenBindModal,
  onCloseBindModal,
  onStorefrontUpdated,
  showToast,
}: UpstreamCatalogTabProps) {
  return (
    <div className="space-y-6">
      <UpstreamBindingsTable
        bindings={bindings}
        onStorefrontUpdated={onStorefrontUpdated}
        showToast={showToast}
      />

      <UpstreamItemsTable
        sources={sources}
        selectedSourceId={selectedSourceId}
        items={items}
        itemsLoading={itemsLoading}
        syncingId={syncingId}
        hasLocalProducts={products.length > 0}
        onSelectSource={onSelectSource}
        onSyncSource={onSyncSource}
        onInspectItem={onInspectItem}
        onOpenBindModal={onOpenBindModal}
        onStorefrontUpdated={onStorefrontUpdated}
        showToast={showToast}
      />

      {bindModalItem !== null && (
        <Suspense fallback={null}>
          <LazyUpstreamBindSkuCard
            item={bindModalItem}
            products={products}
            onClose={onCloseBindModal}
            onStorefrontUpdated={onStorefrontUpdated}
            showToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
});

export default UpstreamCatalogTab;
